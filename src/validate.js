import { badRequest } from './errors.js';

export const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,126}$/;
export const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
export const NAMESPACE_RE = /^[A-Za-z0-9._-]{1,63}$/;
export const TOOL_RE = /^[A-Za-z0-9._-]{1,32}$/;

export function requireString(value, field, { max = 4096, min = 1 } = {}) {
  if (typeof value !== 'string') {
    throw badRequest(`Field "${field}" must be a string`, { field });
  }
  const trimmed = value;
  if (trimmed.length < min || trimmed.length > max) {
    throw badRequest(`Field "${field}" must be ${min}-${max} characters`, { field });
  }
  return trimmed;
}

export function requireRef(value, field = 'ref') {
  const ref = requireString(value, field, { max: 127 });
  if (!REF_RE.test(ref) || ref.includes('..') || ref.startsWith('/')) {
    throw badRequest(`Field "${field}" is not a valid git ref`, { field, value: ref });
  }
  return ref;
}

export function requireCommit(value, field = 'commit') {
  const commit = requireString(value, field, { max: 40 });
  if (!COMMIT_RE.test(commit)) {
    throw badRequest(`Field "${field}" must be a 7-40 char hex commit`, { field, value: commit });
  }
  return commit.toLowerCase();
}

export function requireNamespace(value, field = 'namespace') {
  const ns = requireString(value, field, { max: 63 });
  if (!NAMESPACE_RE.test(ns)) {
    throw badRequest(`Field "${field}" must match ${NAMESPACE_RE}`, { field, value: ns });
  }
  return ns;
}

/**
 * Normalise the declared input map into a stable, copy-safe object.
 * Keys are dotted/plain identifiers; values are flat scalars or arrays of
 * scalars. Anything else is rejected: a cache key must be reconstructible from
 * a single small JSON document, not an arbitrary blob.
 */
export function normaliseInputs(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('Field "inputs" must be an object of scalar values');
  }
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(key)) {
      throw badRequest(`Input key "${key}" is not a valid identifier`);
    }
    if (isScalar(raw)) {
      out[key] = raw;
    } else if (Array.isArray(raw) && raw.every(isScalar)) {
      out[key] = raw.map((v) => v);
    } else {
      throw badRequest(`Input "${key}" must be a string, number, boolean, or array of those`);
    }
  }
  return out;
}

function isScalar(v) {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}
