import { createHash, randomUUID } from 'node:crypto';

import { HttpError, badRequest, conflict, notFound, unprocessable } from './errors.js';
import { isDigest } from './blobstore.js';
import { now, tx } from './db.js';
import {
  assertWritable,
  branchName,
  namespaceKind,
} from './policy.js';
import { deriveCacheKey, canonicalJson, normaliseToolchain } from './cachekey.js';
import { ensureBuild } from './auth.js';

export const DEFAULT_ATTEMPT_TTL_MS = 15 * 60 * 1000;

/**
 * Publish protocol (three phases, all-or-nothing visibility):
 *
 *  begin  - the client locks a manifest: layer, commit, toolchain, declared
 *           inputs, and the exact file list with sizes + sha256 digests. The
 *           server derives the cache key from the same inputs, checks trust,
 *           and writes an `open` attempt row. Nothing is visible yet.
 *
 *  upload - each file is streamed into staging and hashed *again* server-side.
 *           The bytes must match the digest the client locked. A mismatch
 *           aborts the whole attempt - you cannot cherry-pick one good file
 *           out of a bad layer.
 *
 *  seal   - every locked file must have arrived intact. Then, inside a single
 *           IMMEDIATE SQLite transaction, the server re-checks: not cancelled,
 *           not expired, still permitted to write. Only then are entry rows
 *           inserted and the attempt flipped to `committed`.
 *
 * A build that dies mid-upload leaves an `abandoned` attempt with no entries.
 * A reader therefore can never observe a partially-written layer.
 */
export function createPublishService({ db, blobs, policy, attemptTtlMs = DEFAULT_ATTEMPT_TTL_MS }) {
  const stmt = {
    insertAttempt: db.prepare(`
      INSERT INTO publish_attempts
        (attempt_id, build_id, layer, cache_key, namespace, branch, commit_sha, ref, toolchain,
         inputs, manifest, principal, role, reason, state, created_at, deadline_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)`),
    getAttempt: db.prepare('SELECT * FROM publish_attempts WHERE attempt_id = ?'),
    recordFile: db.prepare(`
      INSERT INTO attempt_files (attempt_id, name, digest, size, uploaded_at)
      VALUES (?,?,?,?,?)
      ON CONFLICT (attempt_id, name) DO UPDATE SET
        digest = excluded.digest, size = excluded.size, uploaded_at = excluded.uploaded_at`),
    attemptFiles: db.prepare('SELECT name, digest, size FROM attempt_files WHERE attempt_id = ?'),
    sealAttempt: db.prepare(
      `UPDATE publish_attempts SET state = 'committed', sealed_at = ?, committed_at = ?
       WHERE attempt_id = ? AND state = 'open'`,
    ),
    abandonAttempt: db.prepare(
      `UPDATE publish_attempts SET state = 'abandoned', sealed_at = ?, reject_code = ?,
         reject_detail = ? WHERE attempt_id = ? AND state IN ('open')`,
    ),
    openAttempts: db.prepare("SELECT * FROM publish_attempts WHERE state = 'open'"),
    insertEntry: db.prepare(`
      INSERT INTO entries
        (layer, cache_key, namespace_id, commit_sha, ref, toolchain, inputs, manifest, digest, size,
         media, attempt_id, principal, role, branch, reason, created_at, verified_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    namespaceId: db.prepare('SELECT id FROM namespaces WHERE ns = ?'),
    insertNamespace: db.prepare(
      'INSERT INTO namespaces (ns, kind, owner, created_at) VALUES (?,?,?,?)',
    ),
    entryByKey: db.prepare(`
      SELECT e.*, n.ns AS namespace FROM entries e JOIN namespaces n ON n.id = e.namespace_id
      WHERE e.layer = ? AND e.cache_key = ? AND e.namespace_id = ?`),
    anyEntryForKey: db.prepare(`
      SELECT e.id, e.digest, e.commit_sha, n.ns AS namespace FROM entries e
      JOIN namespaces n ON n.id = e.namespace_id
      WHERE e.layer = ? AND e.cache_key = ?`),
  };

  function ensureNamespace(ns, kind, owner) {
    const existing = stmt.namespaceId.get(ns);
    if (existing) return existing.id;
    const r = stmt.insertNamespace.run(ns, kind, owner, now());
    return Number(r.lastInsertRowid);
  }

  function validateManifest(body) {
    const layer = body.layer;
    if (typeof layer !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(layer)) {
      throw badRequest('Field "layer" must be a 1-64 char identifier', { field: 'layer' });
    }
    const commit = String(body.commit ?? '').toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(commit)) {
      throw badRequest('Field "commit" must be a 7-40 char hex commit', { field: 'commit' });
    }
    const namespace = body.namespace;
    if (typeof namespace !== 'string') throw badRequest('Field "namespace" is required');
    if (!namespaceKind(namespace)) throw badRequest('Unknown namespace form', { namespace });

    // Toolchain goes through the same normaliser the key uses, so the stored
    // metadata and the key preimage can never disagree.
    const toolchain = normaliseToolchain(normaliseMap(body.toolchain, 'toolchain'));
    const inputs = normaliseMap(body.inputs, 'inputs');

    const files = body.files;
    if (!Array.isArray(files) || files.length === 0) {
      throw badRequest('Field "files" must be a non-empty array of {name,size,digest}');
    }
    if (files.length > 4096) throw badRequest('Too many files in layer manifest');
    const seen = new Set();
    let total = 0;
    const normalised = files.map((f, i) => {
      if (!f || typeof f !== 'object') throw badRequest(`files[${i}] must be an object`);
      const name = f.name;
      if (typeof name !== 'string' || name.length === 0 || name.length > 512)
        throw badRequest(`files[${i}].name must be a 1-512 char string`);
      if (name.includes('\u0000') || name.startsWith('/') || name.split('/').includes('..'))
        throw badRequest(`files[${i}].name must be a relative path without ".."`);
      if (seen.has(name)) throw badRequest(`Duplicate file in manifest: ${name}`);
      seen.add(name);
      if (!isDigest(f.digest)) throw badRequest(`files[${i}].digest must be sha256:<64 hex>`);
      if (!Number.isSafeInteger(f.size) || f.size < 0)
        throw badRequest(`files[${i}].size must be a non-negative integer`);
      total += f.size;
      return { name, size: f.size, digest: f.digest };
    });

    // Sorted by name so two clients describing the same layer agree on the
    // manifest digest regardless of enumeration order.
    const sorted = [...normalised].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      layer,
      namespace,
      commit,
      ref: typeof body.ref === 'string' ? body.ref : null,
      toolchain,
      inputs,
      files: sorted,
      fileCount: sorted.length,
      totalBytes: total,
    };
  }

  function normaliseMap(value, field) {
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value))
      throw badRequest(`Field "${field}" must be an object`);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(k))
        throw badRequest(`Field "${field}" has an invalid key: ${k}`);
      const scalar = (v) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
      if (Array.isArray(v)) {
        // Arrays are allowed only when every member is a scalar; they are
        // ordered in the key, so a client must treat them as ordered inputs.
        if (v.length > 1024 || !v.every(scalar))
          throw badRequest(`Field "${field}.${k}" must be a scalar or array of scalars`);
        out[k] = v.map((x) => x);
        continue;
      }
      if (!scalar(v))
        throw badRequest(`Field "${field}.${k}" must be a string, number, boolean, or array`);
      out[k] = v;
    }
    return out;
  }

  function manifestDigest(files) {
    return createHash('sha256').update(canonicalJson(files)).digest('hex');
  }

  function begin(body, ctx) {
    const manifest = validateManifest(body);
    const { branch, principal, buildId } = ctx;

    assertWritable(policy, principal, manifest.namespace, branch);
    const kind = namespaceKind(manifest.namespace);
    ensureNamespace(manifest.namespace, kind, kind === 'branch' ? branchName(manifest.namespace) : null);

    const cacheKey = deriveCacheKey({
      layer: manifest.layer,
      commit: manifest.commit,
      toolchain: manifest.toolchain,
      inputs: manifest.inputs,
    });

    // If the client already computed a key, it must match ours. This is the
    // check that catches a toolchain/input drift between client and server.
    if (body.cacheKey && body.cacheKey !== cacheKey) {
      throw conflict('Client cache key does not match the server-derived key', {
        clientKey: body.cacheKey,
        serverKey: cacheKey,
      });
    }

    const attemptId = typeof body.attemptId === 'string' && body.attemptId
      ? body.attemptId
      : `att_${randomUUID()}`;
    if (stmt.getAttempt.get(attemptId)) throw conflict('Attempt already exists', { attemptId });

    ensureBuild(db, { buildId, branch, principal });
    const deadline = now() + attemptTtlMs;
    stmt.insertAttempt.run(
      attemptId,
      buildId,
      manifest.layer,
      cacheKey,
      manifest.namespace,
      branch,
      manifest.commit,
      manifest.ref,
      JSON.stringify(manifest.toolchain),
      JSON.stringify(manifest.inputs),
      JSON.stringify(manifest.files),
      principal?.label ?? null,
      principal?.role ?? null,
      typeof body.reason === 'string' ? body.reason.slice(0, 1000) : null,
      now(),
      deadline,
    );

    return {
      attemptId,
      buildId,
      cacheKey,
      namespace: manifest.namespace,
      manifestDigest: manifestDigest(manifest.files),
      expected: { files: manifest.fileCount, bytes: manifest.totalBytes },
      uploads: manifest.files.map((f) => ({
        name: f.name,
        digest: f.digest,
        size: f.size,
        uploadUrl: `/v1/publish/${attemptId}/upload?name=${encodeURIComponent(f.name)}`,
      })),
      expiresAt: deadline,
    };
  }

  function assertOpen(attemptId) {
    const row = stmt.getAttempt.get(attemptId);
    if (!row) throw notFound('Unknown publish attempt');
    if (row.state !== 'open') throw conflict(`Attempt is ${row.state}`, { state: row.state });
    if (Date.now() > row.deadline_at) {
      abandon(attemptId, 'expired', 'Attempt expired before seal');
      throw conflict('Attempt expired before seal', { state: 'abandoned' });
    }
    return row;
  }

  async function upload(attemptId, name, source, ctx, { declaredSize } = {}) {
    const attempt = assertOpen(attemptId);
    if (attempt.build_id !== ctx.buildId) throw conflict('Attempt belongs to a different build');
    const files = JSON.parse(attempt.manifest);
    const file = files.find((f) => f.name === name);
    if (!file) throw badRequest(`File "${name}" is not in the locked manifest`);
    if (declaredSize != null && Number(declaredSize) !== file.size) {
      abandon(attemptId, 'partial_upload', `Declared size ${declaredSize} != manifest ${file.size}`);
      throw unprocessable('Declared size does not match the locked manifest', {
        declared: Number(declaredSize),
        expected: file.size,
      });
    }

    let ingested;
    try {
      ingested = await blobs.ingest(source, {
        declaredDigest: file.digest,
        declaredSize: file.size,
      });
    } catch (err) {
      // A bad file poisons the attempt: the layer can no longer be sealed from
      // what the client said it would send.
      abandon(attemptId, err.code ?? 'upload_failed', err.message);
      throw err;
    }

    const current = stmt.attemptFiles.all(attemptId);
    const duplicate = current.find((f) => f.name === name);
    if (duplicate && (duplicate.digest !== ingested.digest || duplicate.size !== ingested.size)) {
      abandon(attemptId, 'duplicate_file_conflict', `File "${name}" re-uploaded with different bytes`);
      throw conflict('File was already uploaded with different bytes', { name });
    }
    stmt.recordFile.run(attemptId, name, ingested.digest, ingested.size, now());
    return { name, digest: ingested.digest, size: ingested.size };
  }

  function seal(attemptId, ctx) {
    const attempt = assertOpen(attemptId);
    if (attempt.build_id !== ctx.buildId) throw conflict('Attempt belongs to a different build');

    const expected = JSON.parse(attempt.manifest);
    const received = Object.fromEntries(
      stmt.attemptFiles.all(attemptId).map((r) => [r.name, r]),
    );
    const missing = expected.filter((f) => !received[f.name]);
    if (missing.length) {
      throw conflict('Cannot seal: files missing from upload', {
        missing: missing.slice(0, 20).map((f) => f.name),
        missingCount: missing.length,
      });
    }
    for (const f of expected) {
      const r = received[f.name];
      if (r.digest !== f.digest || r.size !== f.size) {
        abandon(attemptId, 'partial_upload', `File "${f.name}" does not match the locked manifest`);
        throw unprocessable('Uploaded files do not match the locked manifest', {
          file: f.name,
          expected: { digest: f.digest, size: f.size },
          received: r,
        });
      }
    }

    const layerDigest = `sha256:${manifestDigest(expected)}`;
    const total = expected.reduce((a, f) => a + f.size, 0);

    const outcome = tx(db, () => {
      const openAgain = stmt.getAttempt.get(attemptId);
      if (!openAgain || openAgain.state !== 'open') {
        throw conflict(`Attempt is ${openAgain?.state ?? 'missing'}`, { state: openAgain?.state });
      }
      if (Date.now() > openAgain.deadline_at) {
        throw conflict('Attempt expired before seal');
      }
      const build = db.prepare('SELECT * FROM builds WHERE build_id = ?').get(ctx.buildId);
      if (build?.cancelled_at) {
        throw new HttpError(409, 'build_cancelled', 'Build was cancelled during publish', {
          cancelledAt: build.cancelled_at,
          reason: build.cancel_reason,
          attemptId,
        });
      }
      assertWritable(policy, ctx.principal, openAgain.namespace, ctx.branch);
      const nsRow = stmt.namespaceId.get(openAgain.namespace);
      if (!nsRow) throw notFound('Namespace disappeared');
      const nsId = nsRow.id;

      const existing = stmt.entryByKey.get(openAgain.layer, openAgain.cache_key, nsId);
      if (existing) {
        if (existing.digest === layerDigest) {
          return { entryId: existing.id, idempotent: true, namespace: existing.namespace };
        }
        // Two different layers claim the same (key, namespace). First writer
        // wins; the second is told exactly why so the pipeline fails loudly
        // rather than silently building on a different artifact.
        throw conflict('A different layer is already published for this key', {
          existing: {
            digest: existing.digest,
            namespace: existing.namespace,
            commit: existing.commit_sha,
            attemptId: existing.attempt_id,
          },
          incoming: { digest: layerDigest, namespace: openAgain.namespace },
        });
      }

      // Same value shape but different bytes elsewhere (e.g. a branch override
      // that diverged from the shared layer). That is legal - it is a distinct
      // version - but it is recorded on the entry so the run page can show it.
      const sibling = stmt
        .anyEntryForKey.all(openAgain.layer, openAgain.cache_key)
        .find((e) => e.namespace !== openAgain.namespace && e.digest !== layerDigest);
      const divergedFrom = sibling ? { entryId: sibling.id, namespace: sibling.namespace } : null;

      const r = stmt.insertEntry.run(
        openAgain.layer,
        openAgain.cache_key,
        nsId,
        openAgain.commit_sha,
        openAgain.ref,
        openAgain.toolchain,
        openAgain.inputs,
        JSON.stringify(expected),
        layerDigest,
        total,
        'application/x-tar',
        attemptId,
        openAgain.principal,
        openAgain.role,
        openAgain.branch,
        openAgain.reason,
        now(),
        now(),
      );
      stmt.sealAttempt.run(now(), now(), attemptId);
      return {
        entryId: Number(r.lastInsertRowid),
        idempotent: false,
        namespace: openAgain.namespace,
        divergedFrom,
      };
    });

    return {
      entryId: outcome.entryId,
      attemptId,
      cacheKey: attempt.cache_key,
      layer: attempt.layer,
      namespace: outcome.namespace,
      commit: attempt.commit_sha,
      digest: layerDigest,
      size: total,
      fileCount: expected.length,
      publisher: { principal: attempt.principal, role: attempt.role, branch: attempt.branch },
      idempotent: outcome.idempotent,
      divergedFrom: outcome.divergedFrom ?? null,
      manifestUrl: `/v1/entries/${outcome.entryId}`,
      archiveUrl: `/v1/entries/${outcome.entryId}/archive`,
    };
  }

  function abandon(attemptId, code, detail) {
    const r = stmt.abandonAttempt.run(now(), code ?? 'abandoned', detail ?? null, attemptId);
    return r.changes > 0;
  }

  /** Mark every open attempt of a build abandoned. Called on cancel. */
  function abandonBuild(buildId, code, detail) {
    const rows = stmt.openAttempts.all().filter((a) => a.build_id === buildId);
    for (const a of rows) {
      stmt.abandonAttempt.run(now(), code, detail, a.attempt_id);
      // Staged blobs stay content-addressed and are reclaimed by the GC only
      // once nothing references them; an abandoned attempt never owns them.
    }
    return rows.map((a) => a.attempt_id);
  }

  /** Abandon attempts past their deadline. Called by a periodic sweeper. */
  function sweepExpired(nowMs = Date.now()) {
    const expired = stmt.openAttempts.all().filter((a) => nowMs > a.deadline_at);
    for (const a of expired) {
      stmt.abandonAttempt.run(nowMs, 'expired', 'Attempt expired before seal', a.attempt_id);
    }
    return expired.map((a) => a.attempt_id);
  }

  function getAttemptRow(attemptId) {
    return stmt.getAttempt.get(attemptId) ?? null;
  }

  return { begin, upload, seal, abandon, abandonBuild, sweepExpired, getAttemptRow, manifestDigest };
}

export { branchName };
