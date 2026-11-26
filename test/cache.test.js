import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { startTestServer, Client, publishLayer, issueToken, createHash } from '../src/client.js';

const TOOLCHAIN = { compiler: 'clang-18.1', target: 'x86_64-linux-gnu', runtime: 'node-24' };
const INPUTS = { sourceTree: 'sha256:aaaa', flags: '-O2' };
const COMMIT = 'a1b2c3d4e5f6';

async function server() {
  const app = await startTestServer();
  const trusted = await issueToken(app, { label: 'trusted', role: 'maintainer', branch: 'main' });
  const stranger = await issueToken(app, { label: 'stranger', role: 'stranger', branch: 'contrib/x' });
  const admin = await issueToken(app, { label: 'admin', role: 'admin', branch: null });
  return { app, trusted, stranger, admin };
}

const client = (app, token, branch, buildId) =>
  new Client({ baseUrl: app.baseUrl, token, branch, buildId });

const sha = (s) => createHash('sha256').update(s).digest('hex');

test('cache key includes toolchain, inputs, and is order-independent', async () => {
  const { deriveCacheKey } = await import('../src/cachekey.js');
  const base = { layer: 'compile', commit: COMMIT, toolchain: TOOLCHAIN, inputs: INPUTS };
  const a = deriveCacheKey(base);
  const reordered = deriveCacheKey({
    ...base,
    toolchain: { runtime: TOOLCHAIN.runtime, target: TOOLCHAIN.target, compiler: TOOLCHAIN.compiler },
    inputs: { flags: '-O2', sourceTree: 'sha256:aaaa' },
  });
  assert.equal(a, reordered, 'key is independent of map key order');

  const otherToolchain = deriveCacheKey({ ...base, toolchain: { ...TOOLCHAIN, compiler: 'clang-17' } });
  assert.notEqual(a, otherToolchain, 'toolchain change changes the key');

  const otherInput = deriveCacheKey({ ...base, inputs: { ...INPUTS, flags: '-O3' } });
  assert.notEqual(a, otherInput, 'input change changes the key');

  const otherLayer = deriveCacheKey({ ...base, layer: 'test' });
  assert.notEqual(a, otherLayer, 'layer kind changes the key');
});

test('a stranger may read shared layers but not publish them', async () => {
  const { app, trusted, stranger } = await server();
  try {
    const pub = await publishLayer(client(app, trusted, 'main', 'b-pub'), {
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'out.bin': 'trusted artifact' },
    });

    const hit = await client(app, stranger, 'contrib/x', 'b-fork').lookup({
      layer: 'compile',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
    });
    assert.equal(hit.hit, true);
    assert.equal(hit.entry.namespace, 'ns/shared/deps');
    assert.equal(hit.entry.publisher.principal, 'trusted');

    await assert.rejects(
      client(app, stranger, 'contrib/x', 'b-fork-2').beginPublish({
        layer: 'compile',
        namespace: 'ns/shared/deps',
        commit: COMMIT,
        toolchain: TOOLCHAIN,
        inputs: INPUTS,
        files: [{ name: 'x', size: 1, digest: 'sha256:' + '0'.repeat(64) }],
      }),
      (err) => err.status === 403,
    );
    assert.ok(pub.sealed.entryId > 0);
  } finally {
    await app.close();
  }
});

test('a stranger cannot read another branch namespace, and is bound to its own branch', async () => {
  const { app, trusted, stranger } = await server();
  try {
    const relToken = await issueToken(app, { label: 'rel-1', role: 'maintainer', branch: 'release/1' });
    const pub = await publishLayer(client(app, relToken, 'release/1', 'b-rel'), {
      layer: 'compile',
      namespace: 'ns/branch/release/1',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'rel.bin': 'release only' },
    });
    const [forkToken] = await Promise.all([
      issueToken(app, { label: 'other-fork', role: 'stranger', branch: 'contrib/y' }),
    ]);
    const peek = client(app, forkToken, 'contrib/y', 'b-peek');
    const res = await fetch(`${app.baseUrl}/v1/entries/${pub.sealed.entryId}`, {
      headers: { authorization: `Bearer ${forkToken}`, 'x-stratum-branch': 'contrib/y' },
    });
    assert.equal(res.status, 403, 'cannot fetch another branch entry');

    // Naming a different branch than the token is bound to is rejected.
    const spoof = client(app, stranger, 'release/1', 'b-spoof');
    await assert.rejects(
      spoof.beginPublish({
        layer: 'compile',
        namespace: 'ns/branch/release/1',
        commit: COMMIT,
        toolchain: TOOLCHAIN,
        inputs: INPUTS,
        files: [{ name: 'a', size: 1, digest: 'sha256:' + '0'.repeat(64) }],
      }),
      (err) => err.status === 401,
    );
  } finally {
    await app.close();
  }
});

test('partial upload cannot be sealed and is invisible to another build', async () => {
  const { app, stranger } = await server();
  try {
    const c = client(app, stranger, 'contrib/x', 'b-partial');
    const begin = await c.beginPublish({
      layer: 'compile',
      namespace: 'ns/branch/contrib/x',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: [
        { name: 'a.bin', size: 5, digest: 'sha256:' + sha('hello') },
        { name: 'b.bin', size: 5, digest: 'sha256:' + sha('world') },
      ],
    });
    await c.upload(begin.attemptId, 'a.bin', Buffer.from('hello'));
    await assert.rejects(c.seal(begin.attemptId), (err) => err.status === 409);

    const other = client(app, stranger, 'contrib/x', 'b-partial-reader');
    const probe = await other.lookup({
      layer: 'compile',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
    });
    assert.equal(probe.hit, false);

    const db = app.service.db;
    const entries = db.prepare('SELECT COUNT(*) c FROM entries').get().c;
    const open = db.prepare("SELECT COUNT(*) c FROM publish_attempts WHERE state = 'open'").get().c;
    assert.equal(entries, 0, 'no entry exists for an unsealed attempt');
    assert.equal(open, 1, 'attempt remains open (files can still arrive)');
  } finally {
    await app.close();
  }
});

test('cancelling a build mid-publish refuses the seal and leaves no entry behind', async () => {
  const { app, stranger, admin } = await server();
  try {
    const c = client(app, stranger, 'contrib/x', 'b-cancel');
    const begin = await c.beginPublish({
      layer: 'compile',
      namespace: 'ns/branch/contrib/x',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: [{ name: 'x.bin', size: 3, digest: 'sha256:' + sha('xyz') }],
    });
    await c.upload(begin.attemptId, 'x.bin', Buffer.from('xyz'));

    await client(app, admin, 'contrib/x', null).json('POST', '/v1/builds/b-cancel/cancel', {
      reason: 'operator stopped it',
      branch: 'contrib/x',
    });

    await assert.rejects(c.seal(begin.attemptId), (err) => err.status === 409);
    const db = app.service.db;
    assert.equal(db.prepare('SELECT COUNT(*) c FROM entries').get().c, 0);
    const att = db.prepare('SELECT * FROM publish_attempts WHERE attempt_id = ?').get(begin.attemptId);
    assert.equal(att.state, 'abandoned');
    assert.equal(att.reject_code, 'build_cancelled');
  } finally {
    await app.close();
  }
});

test('digest mismatch during upload poisons the attempt; nothing becomes visible', async () => {
  const { app, stranger } = await server();
  try {
    const c = client(app, stranger, 'contrib/x', 'b-bad-bytes');
    const begin = await c.beginPublish({
      layer: 'compile',
      namespace: 'ns/branch/contrib/x',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: [{ name: 'x.bin', size: 3, digest: 'sha256:' + sha('expected') }],
    });
    await assert.rejects(
      c.upload(begin.attemptId, 'x.bin', Buffer.from('malicious')),
      (err) => err.status === 422,
    );
    const att = app.service.db
      .prepare('SELECT * FROM publish_attempts WHERE attempt_id = ?')
      .get(begin.attemptId);
    assert.equal(att.state, 'abandoned');
    assert.equal(app.service.db.prepare('SELECT COUNT(*) c FROM entries').get().c, 0);
  } finally {
    await app.close();
  }
});

test('concurrent publishes of the same key: one entry, identical content is idempotent', async () => {
  const { app, trusted } = await server();
  try {
    const relToken = await issueToken(app, { label: 'rel-2', role: 'maintainer', branch: 'release/2' });
    const body = {
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'same.bin': 'identical bytes' },
    };
    const [a, b] = await Promise.all([
      publishLayer(client(app, trusted, 'main', 'b-race-1'), body),
      publishLayer(client(app, relToken, 'release/2', 'b-race-2'), body),
    ]);
    assert.equal(a.sealed.entryId, b.sealed.entryId, 'both writers resolve to one entry');
    assert.equal(
      a.sealed.idempotent !== b.sealed.idempotent,
      true,
      'exactly one writer created the entry',
    );
    assert.equal(app.service.db.prepare('SELECT COUNT(*) c FROM entries').get().c, 1);
  } finally {
    await app.close();
  }
});

test('different content under the same key is rejected loudly', async () => {
  const { app, trusted } = await server();
  try {
    await publishLayer(client(app, trusted, 'main', 'b-1'), {
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'a.bin': 'first' },
    });
    const c = client(app, trusted, 'main', 'b-2');
    const begin = await c.beginPublish({
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: [{ name: 'a.bin', size: 7, digest: 'sha256:' + sha('second!') }],
    });
    await c.upload(begin.attemptId, 'a.bin', Buffer.from('second!'));
    await assert.rejects(c.seal(begin.attemptId), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.body.error, 'conflict');
      assert.ok(err.body.detail.existing);
      return true;
    });
    assert.equal(app.service.db.prepare('SELECT COUNT(*) c FROM entries').get().c, 1);
  } finally {
    await app.close();
  }
});

test('corrupting a stored blob quarantines the entry and every later lookup skips it', async () => {
  const { app, trusted, stranger } = await server();
  try {
    const pub = await publishLayer(client(app, trusted, 'main', 'b-pub'), {
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'a.bin': 'payload' },
    });
    const manifest = JSON.parse(
      app.service.db.prepare('SELECT manifest FROM entries WHERE id = ?').get(pub.sealed.entryId).manifest,
    );
    await fs.writeFile(app.service.blobs.finalPath(manifest[0].digest), 'tampered');

    const c = client(app, stranger, 'contrib/x', 'b-corrupt-read');
    const r = await c.lookup({ layer: 'compile', commit: COMMIT, toolchain: TOOLCHAIN, inputs: INPUTS });
    assert.equal(r.hit, false);
    assert.ok(r.considered.some((x) => x.reason === 'verification_failed'));

    const db = app.service.db;
    assert.ok(db.prepare('SELECT quarantined_at FROM entries WHERE id = ?').get(pub.sealed.entryId).quarantined_at);
    const vf = db.prepare('SELECT * FROM verification_failures').all();
    assert.equal(vf.length, 1);
    assert.equal(vf[0].reason, 'member_blob_invalid');
  } finally {
    await app.close();
  }
});

test('provenance: a hit resolves to the exact version, attempt and publisher', async () => {
  const { app, trusted, stranger } = await server();
  try {
    const pub = await publishLayer(client(app, trusted, 'main', 'b-provenance'), {
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'a.bin': 'payload' },
      reason: 'nightly shared layer',
    });
    const hit = await client(app, stranger, 'contrib/x', 'b-provenance-read').lookup({
      layer: 'compile',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
    });
    assert.equal(hit.hit, true);
    assert.equal(hit.entry.commit, COMMIT);
    assert.equal(hit.entry.attemptId, pub.begin.attemptId);
    assert.equal(hit.entry.publisher.principal, 'trusted');
    assert.equal(hit.entry.publisher.role, 'maintainer');
    assert.equal(hit.entry.reason, 'nightly shared layer');

    const entry = await client(app, stranger, 'contrib/x', 'b-x').json('GET', `/v1/entries/${hit.entry.id}`);
    assert.equal(entry.provenance.publisher.principal, 'trusted');
    assert.equal(entry.provenance.attemptId, pub.begin.attemptId);
    assert.equal(entry.digest, pub.sealed.digest);
    assert.equal(entry.manifest[0].digest, `sha256:${sha('payload')}`);

    const runs = await (await fetch(`${app.baseUrl}/runs/b-provenance-read`)).text();
    assert.match(runs, /ci-main|trusted/);
    assert.match(runs, new RegExp(pub.begin.attemptId));
  } finally {
    await app.close();
  }
});

test('a branch-local entry shadows a shared one for that branch only', async () => {
  const { app, trusted, stranger } = await server();
  try {
    await publishLayer(client(app, trusted, 'main', 'b-shared'), {
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'shared.bin': 'shared version' },
    });
    const own = await publishLayer(client(app, stranger, 'contrib/x', 'b-local'), {
      layer: 'compile',
      namespace: 'ns/branch/contrib/x',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: { 'local.bin': 'branch override' },
    });

    const ownHit = await client(app, stranger, 'contrib/x', 'b-local-read').lookup({
      layer: 'compile', commit: COMMIT, toolchain: TOOLCHAIN, inputs: INPUTS,
    });
    assert.equal(ownHit.entry.namespace, 'ns/branch/contrib/x');
    assert.equal(ownHit.entry.id, own.sealed.entryId);

    const otherHit = await client(app, trusted, 'main', 'b-main-read').lookup({
      layer: 'compile', commit: COMMIT, toolchain: TOOLCHAIN, inputs: INPUTS,
    });
    assert.equal(otherHit.entry.namespace, 'ns/shared/deps');
  } finally {
    await app.close();
  }
});

test('sealing re-checks write permission, so a revoked token cannot publish', async () => {
  const { app, trusted, admin } = await server();
  try {
    const c = client(app, trusted, 'main', 'b-revoke');
    const begin = await c.beginPublish({
      layer: 'compile',
      namespace: 'ns/shared/deps',
      commit: COMMIT,
      toolchain: TOOLCHAIN,
      inputs: INPUTS,
      files: [{ name: 'a.bin', size: 3, digest: 'sha256:' + sha('abc') }],
    });
    await c.upload(begin.attemptId, 'a.bin', Buffer.from('abc'));

    // Revoke the trusted token after upload but before seal.
    await client(app, admin, 'main', 'b-admin').json('DELETE', '/v1/tokens/trusted');

    await assert.rejects(c.seal(begin.attemptId), (err) => err.status === 401);
    assert.equal(app.service.db.prepare('SELECT COUNT(*) c FROM entries').get().c, 0);
  } finally {
    await app.close();
  }
});

test('first start mints a one-time operator token; a restart does not reprint it', async () => {
  const dir = await fs.mkdtemp(path.join('/tmp', 'stratum-boot-'));
  const first = await startTestServer({ dataDir: dir });
  try {
    const token = first.service.operatorToken;
    assert.ok(token && token.startsWith('sk_'), 'operator token is minted on an empty data dir');
    const whoami = await client(first, token, 'main', 'b-boot').json('GET', '/v1/tokens');
    assert.ok(whoami.tokens.some((t) => t.label === 'operator' && t.role === 'admin'));
    // Plaintext is not written to disk; only the hash is stored.
    const raw = await fs.readFile(path.join(dir, 'tokens.json'), 'utf8');
    assert.ok(!raw.includes(token), 'token plaintext is never persisted');
    await first.close();

    const second = await startTestServer({ dataDir: dir });
    try {
      assert.equal(second.service.operatorToken, null, 'no second token on restart');
      const list = await client(second, token, 'main', 'b-boot2').json('GET', '/v1/tokens');
      assert.ok(list.tokens.some((t) => t.label === 'operator'), 'the operator token still works');
    } finally {
      await second.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
