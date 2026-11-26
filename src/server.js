import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { HttpError, badRequest, conflict, notFound, unauthorized } from './errors.js';
import { readJson, sendJson, sendText, requireJson, query } from './http-util.js';
import { requirePrincipal, branchContext, buildIdFrom, requireBuildId, recordBuildStart } from './auth.js';
import { createPublishService } from './publish.js';
import { createLookupService, summariseEntry } from './lookup.js';
import { assertReadable } from './policy.js';
import { now } from './db.js';
import { renderHome, renderEntry, renderBuild } from './pages.js';

/**
 * HTTP surface. Every route is small; all stateful rules live in the
 * publish/lookup/policy modules so they can be tested without a socket.
 */
export function createServer(service, { logger = console } = {}) {
  const { db, blobs, policy, tokens } = service;
  const publish = createPublishService({ db, blobs, policy });
  const lookupSvc = createLookupService({ db, blobs, policy });

  const sweeper = setInterval(() => {
    try {
      publish.sweepExpired();
    } catch (err) {
      logger.error?.('sweep failed', err);
    }
  }, 60_000);
  sweeper.unref?.();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      await route(req, res, url);
    } catch (err) {
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.toJSON());
      } else {
        logger.error?.('unhandled', err);
        sendJson(res, 500, { error: 'internal', message: 'Internal server error' });
      }
    }
  });

  async function route(req, res, url) {
    const path = url.pathname;
    const method = req.method;
    const q = query(url);

    // --- unauthenticated ---
    if (path === '/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, time: now() });
    }
    if (path === '/' && method === 'GET') {
      return sendText(res, 200, renderHome(db), { 'content-type': 'text/html; charset=utf-8' });
    }
    if (path.startsWith('/runs/') && method === 'GET') {
      const buildId = decodeURIComponent(path.slice('/runs/'.length));
      return sendHtml(res, 200, renderBuild(db, buildId));
    }
    if (path.startsWith('/entries/') && method === 'GET') {
      const id = Number(path.slice('/entries/'.length));
      if (!Number.isInteger(id)) throw badRequest('Invalid entry id');
      return sendHtml(res, 200, renderEntry(db, id));
    }

    // --- authenticated from here on ---
    const principal = requirePrincipal(req, tokens);

    // Admin: token management
    if (path === '/v1/tokens' && method === 'POST') {
      if (principal.role !== 'admin') throw forbiddenAdmin();
      requireJson(req);
      const body = await readJson(req);
      if (!body.label || typeof body.label !== 'string') throw badRequest('"label" is required');
      const role = body.role ?? 'stranger';
      if (!['admin', 'maintainer', 'trusted', 'stranger'].includes(role))
        throw badRequest('Invalid role');
      const token = await tokens.issue({ label: body.label, role, branch: body.branch ?? null });
      return sendJson(res, 201, { token, label: body.label, role, branch: body.branch ?? null });
    }
    if (path === '/v1/tokens' && method === 'GET') {
      if (principal.role !== 'admin') throw forbiddenAdmin();
      return sendJson(res, 200, { tokens: tokens.list() });
    }
    if (path.startsWith('/v1/tokens/') && method === 'DELETE') {
      if (principal.role !== 'admin') throw forbiddenAdmin();
      const target = decodeURIComponent(path.slice('/v1/tokens/'.length));
      return sendJson(res, 200, { revoked: await tokens.revoke(target) });
    }

    // Builds
    if (path === '/v1/builds' && method === 'POST') {
      requireJson(req);
      const body = await readJson(req);
      const branch = branchContext(req, principal, { body });
      const buildId = body.buildId ?? `build_${randomUUID()}`;
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(buildId)) throw badRequest('Invalid buildId');
      recordBuildStart(db, { buildId, branch, principal });
      return sendJson(res, 201, { buildId, branch, startedAt: now() });
    }
    if (path.startsWith('/v1/builds/') && path.endsWith('/cancel') && method === 'POST') {
      const buildId = decodeURIComponent(path.slice('/v1/builds/'.length, -'/cancel'.length));
      requireJson(req);
      const body = await readJson(req);
      const branch = branchContext(req, principal, { body });
      const build = db.prepare('SELECT * FROM builds WHERE build_id = ?').get(buildId);
      if (!build) throw notFound('Unknown build');
      if (build.branch !== branch && principal.role !== 'admin') {
        throw unauthorized('Build belongs to another branch');
      }
      const abandoned = publish.abandonBuild(buildId, 'build_cancelled', body.reason ?? null);
      db.prepare(
        `UPDATE builds SET cancelled_at = ?, cancel_reason = ? WHERE build_id = ? AND cancelled_at IS NULL`,
      ).run(now(), body.reason ?? null, buildId);
      sendJson(res, 200, { buildId, cancelled: true, abandonedAttempts: abandoned });
      return;
    }

    // Lookup
    if (path === '/v1/lookup' && method === 'POST') {
      requireJson(req);
      const body = await readJson(req);
      const branch = branchContext(req, principal, { body });
      const buildId = buildIdFrom(req, { required: false }) ?? body.buildId;
      if (!buildId) throw badRequest('A build id is required (X-Stratum-Build or "buildId")');
      if (typeof body.layer !== 'string') throw badRequest('"layer" is required');
      if (typeof body.commit !== 'string') throw badRequest('"commit" is required');
      recordBuildStart(db, { buildId, branch, principal });
      const result = await lookupSvc.lookup({
        layer: body.layer,
        commit: body.commit.toLowerCase(),
        toolchain: body.toolchain ?? {},
        inputs: body.inputs ?? {},
        branch,
        buildId,
        principal,
      });
      return sendJson(res, 200, result);
    }

    // Publish
    if (path === '/v1/publish' && method === 'POST') {
      requireJson(req);
      const body = await readJson(req);
      const branch = branchContext(req, principal, { body });
      const buildId = requireBuildId(req);
      recordBuildStart(db, { buildId, branch, principal });
      const result = publish.begin(body, { branch, principal, buildId });
      return sendJson(res, 201, result);
    }
    const m = path.match(/^\/v1\/publish\/([^/]+)\/(upload|seal|abort)$/);
    if (m) {
      const attemptId = decodeURIComponent(m[1]);
      const action = m[2];
      const branch = branchContext(req, principal);
      const buildId = requireBuildId(req);
      if (action === 'upload' && method === 'PUT') {
        const name = q.name;
        if (!name) throw badRequest('Query parameter "name" is required');
        if (!req.headers['content-length']) throw badRequest('Content-Length is required');
        const result = await publish.upload(attemptId, name, req, { branch, principal, buildId }, {
          declaredSize: Number(req.headers['content-length']),
        });
        return sendJson(res, 200, { ...result, attemptId });
      }
      if (action === 'seal' && method === 'POST') {
        const attempt = publish.getAttemptRow(attemptId);
        if (!attempt) throw notFound('Unknown publish attempt');
        if (attempt.branch !== branch) throw unauthorized('Attempt belongs to another branch');
        const result = publish.seal(attemptId, { branch, principal, buildId });
        return sendJson(res, 201, result);
      }
      if (action === 'abort' && method === 'POST') {
        const attempt = publish.getAttemptRow(attemptId);
        if (!attempt) throw notFound('Unknown publish attempt');
        if (attempt.branch !== branch) throw unauthorized('Attempt belongs to another branch');
        const ok = publish.abandon(attemptId, 'client_aborted', 'Client aborted publish');
        return sendJson(res, 200, { attemptId, abandoned: ok });
      }
      throw badRequest('Unsupported publish action');
    }

    // Entries
    const e = path.match(/^\/v1\/entries\/(\d+)(\/archive|\/hits)?$/);
    if (e) {
      const id = Number(e[1]);
      const entry = db
        .prepare(
          `SELECT en.*, n.ns AS namespace FROM entries en JOIN namespaces n ON n.id = en.namespace_id WHERE en.id = ?`,
        )
        .get(id);
      if (!entry) throw notFound('Unknown entry');
      const activeBranch = branchContext(req, principal, { body: { branch: q.branch } });
      assertReadable(policy, principal, entry.namespace, activeBranch);

      if (e[2] === '/hits' && method === 'GET') {
        const hits = db
          .prepare('SELECT * FROM hits WHERE entry_id = ? ORDER BY created_at DESC LIMIT 50')
          .all(id);
        return sendJson(res, 200, { entryId: id, hits });
      }
      if (e[2] === '/archive' && method === 'GET') {
        if (entry.quarantined_at)
          throw conflict('Entry is quarantined and will not be served', {
            reason: entry.quarantine_reason,
          });
        const files = JSON.parse(entry.manifest);
        // Re-verify every member before serving; a shared layer that rotted on
        // disk must not be handed to a pipeline.
        for (const f of files) {
          const proof = await blobs.verify(f.digest);
          if (!proof.ok) {
            db.prepare('UPDATE entries SET quarantined_at = ?, quarantine_reason = ? WHERE id = ?').run(
              now(),
              'member_blob_invalid',
              id,
            );
            throw conflict('Entry failed verification and is now quarantined', {
              reason: 'member_blob_invalid',
              file: f.name,
            });
          }
        }
        return sendArchive(res, entry, files);
      }
      if (method === 'GET') {
        return sendJson(res, 200, {
          ...summariseEntry(entry, entry.cache_key),
          toolchain: JSON.parse(entry.toolchain),
          inputs: JSON.parse(entry.inputs),
          manifest: JSON.parse(entry.manifest),
          provenance: {
            attemptId: entry.attempt_id,
            publisher: { principal: entry.principal, role: entry.role, branch: entry.branch },
            reason: entry.reason,
            publishedAt: entry.created_at,
            verifiedAt: entry.verified_at,
          },
        });
      }
    }

    // Blob
    const b = path.match(/^\/v1\/blobs\/sha256:[0-9a-f]{64}$/);
    if (b && method === 'GET') {
      const digest = path.slice('/v1/blobs/'.length);
      const activeBranch = branchContext(req, principal, { body: { branch: q.branch } });
      // A blob is content-addressed but belongs to some entry; allow it only if
      // some readable, non-quarantined entry references it.
      const ref = db
        .prepare(
          `SELECT en.*, n.ns AS namespace FROM entries en JOIN namespaces n ON n.id = en.namespace_id
           WHERE en.quarantined_at IS NULL AND en.manifest LIKE ?`,
        )
        .all(`%"${digest}"%`);
      const permitted = ref.find((entry) => policy.canRead(principal, entry.namespace, activeBranch));
      if (!permitted) throw notFound('Blob not found');
      const { stream, size } = await blobs.openVerified(digest);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': size,
        'cache-control': 'immutable, max-age=31536000',
      });
      stream.pipe(res);
      return;
    }

    throw notFound(`No route for ${method} ${path}`);
  }

  function sendArchive(res, entry, files) {
    // Layers are stored as a list of content-addressed members; the archive
    // endpoint returns the manifest so a client can fetch/verify members,
    // plus a tarball when every member is local. Keeping the manifest as the
    // primary artifact makes partial availability explicit.
    const json = JSON.stringify({ entryId: entry.id, digest: entry.digest, files }, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(json),
      'x-stratum-manifest-digest': entry.digest,
    });
    res.end(json);
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(html);
  }

  function forbiddenAdmin() {
    return new HttpError(403, 'forbidden', 'Admin role required');
  }

  server.on('close', () => clearInterval(sweeper));
  return server;
}
