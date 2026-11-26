import { createHash } from 'node:crypto';

/**
 * Canonical scalar serialiser. Unlike JSON.stringify this is key-order
 * independent, unambiguous for numbers, and never emits NaN/Infinity.
 */
function canonical(value) {
  if (value === null || value === undefined) return '~';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number in cache key');
    return 'n' + String(value);
  }
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'string') return 's' + escape(value);
  if (Array.isArray(value)) return 'a[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return 'o{' + keys.map((k) => escape(k) + canonical(value[k])).join(',') + '}';
  }
  throw new TypeError(`Unsupported type in cache key: ${typeof value}`);
}

function escape(s) {
  return s.replace(/%/g, '%25').replace(/[/\\;{}\[\],:=#]/g, (c) => '#' + c.codePointAt(0) + ';');
}

/**
 * Toolchain identity. Every axis that can change what a build produces must be
 * listed by the client; the server hashes whatever it is given, so an axis the
 * client omits silently merges two distinct toolchains. The README names the
 * required axes. Optional axes are omitted (null/empty) rather than hashed as
 * empty strings, so a client that does not need them is not forced to invent
 * a value.
 */
export function normaliseToolchain(tc) {
  if (tc == null) return {};
  if (typeof tc !== 'object' || Array.isArray(tc)) throw new TypeError('toolchain must be an object');
  const out = {};
  for (const [k, v] of Object.entries(tc)) {
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else throw new TypeError(`toolchain.${k} must be a scalar`);
  }
  return out;
}

/**
 * Cache key derivation.
 *
 * key = H( schema | layer kind | commit | toolchain | declared inputs )
 *
 * Deliberately *not* part of the key:
 *  - ref/namespace - a shared layer may be reused by many branches; the
 *    branch decides *which namespaces it may read and write*, not what the
 *    content identity is.
 *  - the artifact digest - the key is computed before the build, the digest
 *    is the integrity proof of the value later stored under it. Binding it
 *    into the key would make every lookup impossible before building.
 */
export function deriveCacheKey({ layer, commit, toolchain, inputs, schema = 'v1' }) {
  const parts = [
    ['schema', schema],
    ['layer', layer],
    ['commit', commit],
    ['toolchain', canonical(normaliseToolchain(toolchain))],
    ['inputs', canonical(inputs ?? {})],
  ];
  // Length-prefixed concatenation: no value can smuggle a separator into
  // another field.
  const preimage = parts.map(([k, v]) => `${k.length}:${k}=${String(v).length}:${v}`).join('|');
  const digest = createHash('sha256').update(preimage).digest('hex');
  return `sk1-${digest.slice(0, 56)}`; // 224 bits, fixed width
}

export { canonical };

/** Deterministic JSON for hashing manifests and stored metadata. */
export function canonicalJson(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}
