import { createHash } from 'node:crypto';

import { forbidden } from './errors.js';

/**
 * Trust model
 * -----------
 * Namespaces are typed by their name:
 *   ns/shared/<name>   shared layer. Readable by every authenticated branch.
 *                      Writable only by branches designated trusted (and only
 *                      by maintainer/admin principals).
 *   ns/branch/<branch> a branch's own scratch namespace. Readable and writable
 *                      only by that branch.
 *
 * Roles:
 *   admin       can do everything (used by operators / CI service accounts).
 *   maintainer  trusted branch; may publish shared layers.
 *   trusted     trusted branch; may read shared, write own namespace.
 *   stranger    untrusted branch; may read shared, write own namespace only.
 *
 * The branch *is* the authorization scope. A stranger's token is bound to its
 * branch at creation (or by the ref it presents), so it cannot even name
 * another branch's namespace.
 */

export const ROLES = ['admin', 'maintainer', 'trusted', 'stranger'];

export function hashToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function sharedNamespace(name) {
  return `ns/shared/${name}`;
}

export function branchNamespace(branch) {
  return `ns/branch/${branch}`;
}

export function namespaceKind(ns) {
  if (ns.startsWith('ns/shared/')) return 'shared';
  if (ns.startsWith('ns/branch/')) return 'branch';
  return null;
}

export function sharedName(ns) {
  return ns.slice('ns/shared/'.length);
}

export function branchName(ns) {
  return ns.slice('ns/branch/'.length);
}

export class Policy {
  /**
   * @param {object} opts
   * @param {string[]} opts.trustedBranches branches allowed to publish shared layers
   * @param {string[]} [opts.sharedWritable] if set, restrict which shared layers may be published
   */
  constructor({ trustedBranches = [], sharedWritable = [] } = {}) {
    this.trustedBranches = new Set(trustedBranches);
    this.sharedWritable = new Set(sharedWritable);
  }

  isTrustedBranch(branch) {
    return this.trustedBranches.has(branch) || branch === 'main' || branch.startsWith('release/');
  }

  canRead(principal, ns, branch) {
    const kind = namespaceKind(ns);
    if (kind === 'shared') return principal.role !== 'anonymous';
    if (kind === 'branch') return branchName(ns) === branch;
    return false;
  }

  canWrite(principal, ns, branch) {
    const kind = namespaceKind(ns);
    if (kind === 'branch') return branchName(ns) === branch;
    if (kind === 'shared') {
      if (principal.role === 'admin') return true;
      if (principal.role !== 'maintainer' && principal.role !== 'trusted') return false;
      if (!this.isTrustedBranch(branch)) return false;
      if (this.sharedWritable.size && !this.sharedWritable.has(sharedName(ns))) return false;
      return true;
    }
    return false;
  }

  explainWrite(principal, ns, branch) {
    const kind = namespaceKind(ns);
    if (kind === 'branch') {
      return branchName(ns) === branch
        ? 'own branch namespace'
        : `branch namespace owned by a different branch (${branchName(ns)})`;
    }
    if (kind === 'shared') {
      if (!this.isTrustedBranch(branch)) return `branch "${branch}" is not a trusted branch`;
      if (principal.role !== 'maintainer' && principal.role !== 'trusted' && principal.role !== 'admin')
        return `role "${principal.role}" may not publish shared layers`;
      if (this.sharedWritable.size && !this.sharedWritable.has(sharedName(ns)))
        return `shared layer "${sharedName(ns)}" is not in the writable allow-list`;
      return 'trusted shared publish';
    }
    return 'unknown namespace kind';
  }
}

export function assertReadable(policy, principal, ns, branch) {
  if (!policy.canRead(principal, ns, branch)) {
    throw forbidden(`Principal "${principal.label}" may not read ${ns}`, { namespace: ns });
  }
}

export function assertWritable(policy, principal, ns, branch) {
  if (!policy.canWrite(principal, ns, branch)) {
    throw forbidden(
      `Principal "${principal.label}" (role ${principal.role}) may not publish into ${ns}: ` +
        policy.explainWrite(principal, ns, branch),
      { namespace: ns, branch, role: principal.role },
    );
  }
}

export function defaultNamespaces() {
  return [
    { ns: sharedNamespace('toolchain'), kind: 'shared', owner: null },
    { ns: sharedNamespace('deps'), kind: 'shared', owner: null },
  ];
}
