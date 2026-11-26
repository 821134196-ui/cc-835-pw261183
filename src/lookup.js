import { createHash } from 'node:crypto';

import { badRequest } from './errors.js';
import { now } from './db.js';
import { assertReadable, branchName, namespaceKind } from './policy.js';
import { deriveCacheKey, canonicalJson } from './cachekey.js';

/**
 * Read path / lookup.
 *
 * A lookup returns the *single best* verified entry for (layer, cache key)
 * from the set of namespaces this branch is allowed to read. Candidate
 * namespaces are walked in a fixed priority:
 *
 *   1. this branch's own namespace   (most specific, cheapest rollback)
 *   2. shared namespaces             (the release/toolchain layers)
 *
 * For each candidate:
 *   - namespace must be readable by this principal/branch;
 *   - the entry must not be quarantined;
 *   - the entry's stored manifest must still hash to its recorded digest;
 *   - every member blob must still verify against its digest.
 *
 * Any failure does NOT fall through silently: the failure is recorded, and the
 * candidate is skipped only after being reported in the miss `considered`
 * trace. That way a corrupt shared layer shows up on the run page instead of
 * quietly masquerading as "no cache".
 */
export function createLookupService({ db, blobs, policy }) {
  const stmt = {
    entriesForKey: db.prepare(`
      SELECT e.*, n.ns AS namespace, n.kind AS ns_kind
      FROM entries e JOIN namespaces n ON n.id = e.namespace_id
      WHERE e.layer = ? AND e.cache_key = ?
      ORDER BY e.created_at DESC`),
    insertHit: db.prepare(`
      INSERT INTO hits (build_id, branch, entry_id, namespace, layer, cache_key, commit_sha,
                        principal, role, bytes_saved, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`),
    insertMiss: db.prepare(`
      INSERT INTO misses (build_id, branch, layer, cache_key, commit_sha, considered, created_at)
      VALUES (?,?,?,?,?,?,?)`),
    insertVerificationFailure: db.prepare(`
      INSERT INTO verification_failures (entry_id, build_id, namespace, cache_key, reason, detail,
                                         created_at)
      VALUES (?,?,?,?,?,?,?)`),
    quarantine: db.prepare(
      `UPDATE entries SET quarantined_at = ?, quarantine_reason = ? WHERE id = ? AND quarantined_at IS NULL`,
    ),
  };

  function candidateOrder(entryList, branch) {
    return entryList.slice().sort((a, b) => {
      const rank = (e) => (e.ns_kind === 'branch' && branchName(e.namespace) === branch ? 0 : 1);
      return rank(a) - rank(b) || b.created_at - a.created_at;
    });
  }

  /**
   * Verify one entry end-to-end: manifest digest + every member blob.
   * Returns { ok, reason, memberSize }.
   */
  async function verifyEntry(entry) {
    let files;
    try {
      files = JSON.parse(entry.manifest);
    } catch {
      return { ok: false, reason: 'manifest_unparsable' };
    }
    const digest = 'sha256:' + createHash('sha256').update(canonicalJson(files)).digest('hex');
    if (digest !== entry.digest) {
      return { ok: false, reason: 'manifest_digest_mismatch', actual: digest };
    }
    if (!Array.isArray(files) || files.length === 0) {
      return { ok: false, reason: 'manifest_empty' };
    }
    for (const f of files) {
      const proof = await blobs.verify(f.digest);
      if (!proof.ok) {
        return { ok: false, reason: 'member_blob_invalid', detail: { name: f.name, ...proof } };
      }
      if (proof.size !== f.size) {
        return {
          ok: false,
          reason: 'member_size_mismatch',
          detail: { name: f.name, expected: f.size, actual: proof.size },
        };
      }
    }
    return { ok: true, files };
  }

  /**
   * @param {object} req
   * @param {string} req.branch
   * @param {string} req.buildId
   * @param {object} req.principal
   * @param {object} req.layer / commit / toolchain / inputs
   */
  async function lookup(req) {
    const { layer, commit, toolchain, inputs, branch, buildId, principal } = req;
    if (!buildId) throw badRequest('A build id is required to record a hit');
    const cacheKey = deriveCacheKey({ layer, commit, toolchain, inputs });

    const rows = stmt.entriesForKey.all(layer, cacheKey);
    const considered = [];
    if (rows.length === 0) {
      considered.push({ namespace: null, outcome: 'no_candidates', reason: 'no entry for key' });
    }
    let chosen = null;
    let chosenProof = null;

    const ordered = candidateOrder(rows, branch);
    for (const entry of ordered) {
      if (entry.quarantined_at) {
        considered.push({
          namespace: entry.namespace,
          entryId: entry.id,
          outcome: 'skipped',
          reason: 'quarantined',
          detail: entry.quarantine_reason,
        });
        continue;
      }
      let readable;
      try {
        assertReadable(policy, principal, entry.namespace, branch);
        readable = true;
      } catch {
        readable = false;
      }
      if (!readable) {
        considered.push({
          namespace: entry.namespace,
          entryId: entry.id,
          outcome: 'skipped',
          reason: 'not_readable_for_branch',
        });
        continue;
      }

      const proof = await verifyEntry(entry);
      if (!proof.ok) {
        // Damage is recorded and the entry quarantined so *every* future
        // pipeline sees the same decision and the operator sees the cause.
        stmt.quarantine.run(now(), proof.reason, entry.id);
        stmt.insertVerificationFailure.run(
          entry.id,
          buildId,
          entry.namespace,
          cacheKey,
          proof.reason,
          JSON.stringify(proof.detail ?? { actual: proof.actual ?? null }),
          now(),
        );
        considered.push({
          namespace: entry.namespace,
          entryId: entry.id,
          outcome: 'skipped',
          reason: 'verification_failed',
          detail: proof.reason,
        });
        continue;
      }
      considered.push({ namespace: entry.namespace, entryId: entry.id, outcome: 'chosen' });
      chosen = entry;
      chosenProof = proof;
      break;
    }

    if (!chosen) {
      stmt.insertMiss.run(
        buildId,
        branch,
        layer,
        cacheKey,
        commit,
        JSON.stringify(considered),
        now(),
      );
      return { hit: false, cacheKey, considered };
    }

    const hitId = stmt.insertHit.run(
      buildId,
      branch,
      chosen.id,
      chosen.namespace,
      layer,
      cacheKey,
      commit,
      principal?.label ?? null,
      principal?.role ?? null,
      chosen.size,
      now(),
    );
    return {
      hit: true,
      hitId: Number(hitId.lastInsertRowid),
      cacheKey,
      entry: summariseEntry(chosen, cacheKey),
      files: chosenProof.files.map((f) => ({
        ...f,
        url: `/v1/blobs/${f.digest}`,
      })),
      archiveUrl: `/v1/entries/${chosen.id}/archive`,
      manifestUrl: `/v1/entries/${chosen.id}`,
    };
  }

  return { lookup, verifyEntry, entriesForKey: (l, k) => stmt.entriesForKey.all(l, k) };
}

export function summariseEntry(entry, cacheKey) {
  return {
    id: entry.id,
    namespace: entry.namespace,
    namespaceKind: entry.ns_kind ?? namespaceKind(entry.namespace),
    layer: entry.layer,
    cacheKey,
    commit: entry.commit_sha,
    ref: entry.ref,
    digest: entry.digest,
    size: entry.size,
    attemptId: entry.attempt_id,
    publisher: { principal: entry.principal, role: entry.role, branch: entry.branch },
    reason: entry.reason,
    createdAt: entry.created_at,
    verifiedAt: entry.verified_at,
    quarantinedAt: entry.quarantined_at ?? null,
    quarantineReason: entry.quarantine_reason ?? null,
    links: {
      self: `/v1/entries/${entry.id}`,
      archive: `/v1/entries/${entry.id}/archive`,
      publicRuns: `/v1/entries/${entry.id}/hits`,
    },
  };
}
