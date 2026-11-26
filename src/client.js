import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { hashToken } from './policy.js';
import { canonicalJson } from './cachekey.js';
import { BlobStore, isDigest } from './blobstore.js';
import { boot } from './app.js';

/**
 * Pipeline runner client. It speaks the public HTTP API exactly as a real
 * pipeline would, so tests, demo and CLI all exercise the shipped contract
 * rather than internal shortcuts.
 */
export class Client {
  constructor({ baseUrl, token, branch, buildId, fetchImpl = fetch }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.branch = branch;
    this.buildId = buildId;
    this.fetch = fetchImpl;
  }

  headers(extra = {}) {
    return {
      authorization: `Bearer ${this.token}`,
      'x-stratum-branch': this.branch,
      ...(this.buildId ? { 'x-stratum-build': this.buildId } : {}),
      ...extra,
    };
  }

  async json(method, path, body) {
    const res = await this.fetch(this.baseUrl + path, {
      method,
      headers: this.headers(body ? { 'content-type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const err = new Error(`${method} ${path} -> ${res.status}: ${parsed.message ?? text}`);
      err.status = res.status;
      err.body = parsed;
      throw err;
    }
    return parsed;
  }

  lookup(body) {
    return this.json('POST', '/v1/lookup', body);
  }

  beginPublish(body) {
    return this.json('POST', '/v1/publish', body);
  }

  async upload(attemptId, name, bytes) {
    const res = await this.fetch(
      `${this.baseUrl}/v1/publish/${encodeURIComponent(attemptId)}/upload?name=${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        headers: this.headers({ 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) }),
        body: bytes,
      },
    );
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const err = new Error(`upload ${name} -> ${res.status}: ${parsed.message ?? text}`);
      err.status = res.status;
      err.body = parsed;
      throw err;
    }
    return parsed;
  }

  seal(attemptId) {
    return this.json('POST', `/v1/publish/${attemptId}/seal`, {});
  }

  abort(attemptId) {
    return this.json('POST', `/v1/publish/${attemptId}/abort`, {});
  }
}

/** In-process blob tools used to build layer contents deterministically. */
export function makeBlobs(files) {
  const out = [];
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    out.push({ name, bytes });
  }
  return out;
}

export async function startTestServer({ dataDir, policy } = {}) {
  const dir = dataDir ?? (await fs.mkdtemp(path.join('/tmp', 'stratum-test-')));
  const app = await boot({ dataDir: dir, port: 0, policy });
  return { ...app, dir };
}

export async function issueToken(app, { label, role, branch }) {
  return app.service.tokens.issue({ label, role, branch });
}

export async function seedNamespace(app, { ns, kind = 'shared', owner = null }) {
  const db = app.service.db;
  const exists = db.prepare('SELECT id FROM namespaces WHERE ns = ?').get(ns);
  if (exists) return exists.id;
  const r = db.prepare('INSERT INTO namespaces (ns, kind, owner, created_at) VALUES (?,?,?,?)').run(
    ns,
    kind,
    owner,
    Date.now(),
  );
  return Number(r.lastInsertRowid);
}

/**
 * Publish a layer the way the runner does: begin with a manifest locked,
 * one streaming upload per file, then seal.
 */
export async function publishLayer(client, { layer, namespace, commit, toolchain, inputs, files, reason, cacheKey }) {
  const blobs = makeBlobs(files);
  const manifest = blobs.map((b) => {
    const digest = 'sha256:' + createHash('sha256').update(b.bytes).digest('hex');
    return { name: b.name, size: b.bytes.length, digest };
  });

  const begin = await client.beginPublish({
    layer,
    namespace,
    commit,
    toolchain,
    inputs,
    files: manifest,
    ...(cacheKey ? { cacheKey } : {}),
    ...(reason ? { reason } : {}),
  });

  for (const b of blobs) {
    await client.upload(begin.attemptId, b.name, b.bytes);
  }
  const sealed = await client.seal(begin.attemptId);
  return { begin, sealed, blobs, manifest };
}

export { BlobStore, isDigest, canonicalJson, hashToken, createHash };
