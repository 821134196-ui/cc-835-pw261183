import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { openDatabase, now } from './db.js';
import { BlobStore } from './blobstore.js';
import { Policy, hashToken, defaultNamespaces } from './policy.js';

/**
 * Build a fully-wired service instance. `dataDir` holds sqlite, blobs and the
 * operator token. Tests create isolated instances with :memory: + a temp dir.
 */
export async function createService({
  dataDir,
  dbPath,
  policy: policyOpts,
  tokenStore,
  maxBlobBytes,
  listen,
} = {}) {
  const dir = path.resolve(dataDir ?? path.join(process.cwd(), '.stratum'));
  await fs.mkdir(dir, { recursive: true });
  const db = openDatabase(dbPath ?? path.join(dir, 'stratum.db'));
  const blobs = new BlobStore(path.join(dir, 'blobs'), { maxBlobBytes });
  await blobs.init();

  const policy = new Policy(policyOpts ?? {});
  const tokens = tokenStore ?? new TokenStore(path.join(dir, 'tokens.json'));
  await tokens.load();
  // A brand-new data dir has no principals, and issuing tokens itself requires
  // an admin. Mint one operator token so the service is usable on first start;
  // only its hash is stored, so the plaintext is returned once and never again.
  const operatorToken = await tokens.ensureOperator();

  // Seed default namespaces once.
  if (!db.prepare('SELECT 1 FROM namespaces LIMIT 1').get()) {
    const ins = db.prepare(
      'INSERT INTO namespaces (ns, kind, owner, created_at) VALUES (?, ?, ?, ?)',
    );
    for (const row of defaultNamespaces()) ins.run(row.ns, row.kind, row.owner, now());
  }

  return {
    dir,
    db,
    blobs,
    policy,
    tokens,
    operatorToken,
    async close() {
      blobs.close?.();
      db.close();
    },
  };
}

/**
 * File-backed token store. Stores only SHA-256 of bearer tokens. The operator
 * token is generated on first run with owner-only permissions and printed to
 * stderr; it is never persisted in plaintext.
 */
export class TokenStore {
  constructor(file) {
    this.file = file;
    this.tokens = new Map(); // token_hash -> {label, role, branch, created_at}
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      for (const row of parsed.tokens ?? []) this.tokens.set(row.hash, row);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return this;
  }

  async save() {
    const payload = { version: 1, tokens: [...this.tokens.values()] };
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  /**
   * First-run bootstrap. Returns the plaintext operator token exactly once, or
   * null when the store already has any principal. Called by createService.
   */
  async ensureOperator() {
    if (this.tokens.size > 0) return null;
    const token = await this.issue({ label: 'operator', role: 'admin', branch: null });
    return token;
  }

  async issue({ label, role, branch }) {
    const token = `sk_${randomBytes(24).toString('base64url')}`;
    const hash = hashToken(token);
    this.tokens.set(hash, { hash, label, role, branch, created_at: now() });
    await this.save();
    return token;
  }

  async revoke(labelOrHash) {
    let removed = 0;
    for (const [hash, row] of this.tokens) {
      if (row.hash === labelOrHash || row.label === labelOrHash) {
        this.tokens.delete(hash);
        removed++;
      }
    }
    if (removed) await this.save();
    return removed;
  }

  lookup(token) {
    if (!token) return null;
    return this.tokens.get(hashToken(token)) ?? null;
  }

  list() {
    return [...this.tokens.values()].map(({ hash, ...rest }) => ({
      fingerprint: hash.slice(0, 12),
      ...rest,
    }));
  }
}
