import { badRequest, notFound, unauthorized } from './errors.js';
import { hashToken } from './policy.js';
import { now } from './db.js';
import { REF_RE } from './validate.js';

/**
 * Request authentication.
 *
 * Bearer token -> principal. Every request also names the branch (build)
 * context: either explicitly (`X-Stratum-Branch`) or, for a build id, derived
 * from an active build session. A principal can always be *bound* to one
 * branch; if it is, naming any other branch is a 403 rather than a silent
 * switch - that is what stops a stranger from reading another stranger's
 * namespace.
 */
export function resolvePrincipal(req, tokens) {
  const header = req.headers.authorization ?? req.headers['x-stratum-token'];
  let token = null;
  if (typeof header === 'string') {
    token = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
  }
  if (!token) return null;
  const row = tokens.lookup(token);
  if (!row) return { invalid: true };
  return { label: row.label, role: row.role, branch: row.branch ?? null, hash: hashToken(token) };
}

export function requirePrincipal(req, tokens) {
  const p = resolvePrincipal(req, tokens);
  if (!p) throw unauthorized();
  if (p.invalid) throw unauthorized('Unknown or revoked token');
  return p;
}

/**
 * Resolve the branch context of a request. A principal bound to a branch may
 * only operate on that branch. Unbound admins may name any branch.
 */
export function branchContext(req, principal, { body = null } = {}) {
  const named = req.headers['x-stratum-branch'] ?? body?.branch ?? req.query?.branch ?? null;
  if (principal.branch) {
    if (named && named !== principal.branch) {
      throw unauthorized(
        `Token is bound to branch "${principal.branch}" and may not act as "${named}"`,
      );
    }
    return principal.branch;
  }
  if (!named) throw badRequest('A branch context is required (X-Stratum-Branch or "branch")');
  if (typeof named !== 'string' || !REF_RE.test(named) || named.length > 127) {
    throw badRequest('Branch name is not a valid ref');
  }
  return named;
}

export function buildIdFrom(req, { required = false } = {}) {
  const id = req.headers['x-stratum-build'] ?? req.query?.buildId ?? req.query?.build_id ?? null;
  if (!id) {
    if (required) throw badRequest('A build id is required (X-Stratum-Build)');
    return null;
  }
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
    throw badRequest('Invalid build id');
  }
  return id;
}

export function requireBuildId(req) {
  const id = buildIdFrom(req, { required: true });
  return id;
}

export function ensureBuild(db, { buildId, branch, principal }) {
  const existing = db.prepare('SELECT * FROM builds WHERE build_id = ?').get(buildId);
  if (existing) {
    if (existing.branch !== branch) {
      throw unauthorized(`Build "${buildId}" belongs to branch "${existing.branch}"`);
    }
    return existing;
  }
  db.prepare(
    `INSERT INTO builds (build_id, branch, principal, role, started_at)
     VALUES (?,?,?,?,?)`,
  ).run(buildId, branch, principal?.label ?? null, principal?.role ?? null, now());
  return db.prepare('SELECT * FROM builds WHERE build_id = ?').get(buildId);
}

export const recordBuildStart = ensureBuild;

export function cancelBuild(db, { buildId, reason }) {
  const r = db
    .prepare(
      `UPDATE builds SET cancelled_at = ?, cancel_reason = ?
       WHERE build_id = ? AND cancelled_at IS NULL`,
    )
    .run(now(), reason ?? null, buildId);
  if (r.changes === 0) {
    const existing = db.prepare('SELECT * FROM builds WHERE build_id = ?').get(buildId);
    if (!existing) throw notFound('Unknown build');
  }
  return db.prepare('SELECT * FROM builds WHERE build_id = ?').get(buildId);
}
