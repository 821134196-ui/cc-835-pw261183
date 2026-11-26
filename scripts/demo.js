import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'url';
import { createHash } from 'node:crypto';

import { boot } from '../src/app.js';
import { Client, publishLayer } from '../src/client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, '..', '.demo-stratum');

/**
 * End-to-end demo of the four hazards the cache is built to survive:
 *   1. branch-scoped trust (trusted publishes shared, stranger cannot)
 *   2. toolchain/input keying (right layers hit, wrong toolchain misses)
 *   3. blocked torn publishes (partial upload, aborted attempt, cancelled build,
 *      and a concurrent duplicate-key race)
 *   4. provenance: every hit resolves to an entry, its publisher and attempt.
 *
 * Run with: npm run demo
 */
async function main() {
  await fs.rm(dataDir, { recursive: true, force: true });
  const app = await boot({ dataDir, port: 0 });

  const trustedToken = await app.service.tokens.issue({ label: 'ci-main', role: 'maintainer', branch: 'main' });
  const strangerToken = await app.service.tokens.issue({
    label: 'ci-untrusted',
    role: 'stranger',
    branch: 'contrib/experiment',
  });
  const maintainer2 = await app.service.tokens.issue({ label: 'ci-release', role: 'maintainer', branch: 'release/1.2' });

  const main = (buildId) => new Client({ baseUrl: app.baseUrl, token: trustedToken, branch: 'main', buildId });
  const stranger = (buildId) =>
    new Client({ baseUrl: app.baseUrl, token: strangerToken, branch: 'contrib/experiment', buildId });
  const rel = (buildId) => new Client({ baseUrl: app.baseUrl, token: maintainer2, branch: 'release/1.2', buildId });

  const toolchain = { compiler: 'clang-18.1', target: 'x86_64-linux-gnu', runtime: 'node-24.22' };
  const inputs = { sourceTree: 'sha256:aaaa', flags: '-O2', generated: ['proto/api.proto'] };
  const layerFiles = { 'bin/app.bin': 'ELF...\x00compiled', 'meta.json': '{"target":"x86_64"}' };
  const commit = 'a1b2c3d4e5f60718';

  console.log('1. Trusted branch publishes a shared layer');
  const shared = await publishLayer(main('build-main-1'), {
    layer: 'compile',
    namespace: 'ns/shared/deps',
    commit,
    toolchain,
    inputs,
    files: layerFiles,
    reason: 'baseline dependency layer for main',
  });
  console.log(`   published entry #${shared.sealed.entryId} key=${shared.begin.cacheKey} digest=${shared.sealed.digest}`);

  console.log('2. A stranger branch reads the shared layer (hit)');
  const hit = await stranger('build-fork-1').lookup({ layer: 'compile', commit, toolchain, inputs });
  console.log(`   hit=${hit.hit} namespace=${hit.entry?.namespace} publisher=${hit.entry?.publisher?.principal}`);
  const chain = await trace(app, hit.hitId);
  console.log(`   provenance: build=${chain.build.branch} -> entry#${chain.entry.id} -> attempt ${chain.attempt.attempt_id} -> publisher ${chain.attempt.principal}`);

  console.log('3. Same commit, different toolchain => miss (key includes the toolchain)');
  const drift = await stranger('build-fork-1').lookup({
    layer: 'compile', commit, toolchain: { ...toolchain, compiler: 'clang-17.0' }, inputs,
  });
  console.log(`   hit=${drift.hit} key=${drift.cacheKey.slice(0, 12)}… (differs from ${shared.begin.cacheKey.slice(0, 12)}…)`);

  console.log('4. Stranger tries to publish into the shared namespace => rejected');
  try {
    await stranger('build-fork-2').beginPublish({
      layer: 'compile', namespace: 'ns/shared/deps', commit, toolchain, inputs,
      files: [{ name: 'evil.bin', size: 4, digest: 'sha256:' + '0'.repeat(64) }],
    });
    console.log('   UNEXPECTED: stranger publish accepted');
  } catch (err) {
    console.log(`   rejected with ${err.status}: ${err.body?.message?.slice(0, 80)}`);
  }

  console.log('5. Partial upload cannot be sealed => never visible to another build');
  const forked = stranger('build-fork-3');
  const partial = await forked.beginPublish({
    layer: 'compile', namespace: 'ns/branch/contrib/experiment', commit,
    toolchain: { ...toolchain, compiler: 'clang-19' }, inputs,
    files: [
      { name: 'a.bin', size: 5, digest: 'sha256:' + sha('hello') },
      { name: 'b.bin', size: 5, digest: 'sha256:' + sha('world') },
    ],
  });
  await forked.upload(partial.attemptId, 'a.bin', Buffer.from('hello'));
  // b.bin is never uploaded.
  try {
    await forked.seal(partial.attemptId);
    console.log('   UNEXPECTED: sealed incomplete attempt');
  } catch (err) {
    console.log(`   seal refused (${err.status}): ${err.body?.message}`);
  }
  const probe = await stranger('build-fork-4').lookup({
    layer: 'compile', commit,
    toolchain: { ...toolchain, compiler: 'clang-19' }, inputs,
  });
  console.log(`   another build looking up the same key: hit=${probe.hit} (expected false)`);

  console.log('6. Build cancelled mid-publish => seal refused');
  const victim = stranger('build-fork-5');
  const inflight = await victim.beginPublish({
    layer: 'compile', namespace: 'ns/branch/contrib/experiment', commit,
    toolchain: { ...toolchain, compiler: 'clang-20' }, inputs,
    files: [{ name: 'x.bin', size: 3, digest: 'sha256:' + sha('xyz') }],
  });
  await victim.upload(inflight.attemptId, 'x.bin', Buffer.from('xyz'));
  await cancel(app, 'build-fork-5', 'user stopped the build');
  try {
    await victim.seal(inflight.attemptId);
    console.log('   UNEXPECTED: sealed a cancelled build');
  } catch (err) {
    console.log(`   seal refused (${err.status}): ${err.body?.message}`);
  }

  console.log('7. Concurrent duplicate-key publish: first wins, second sees the same bytes as idempotent');
  const raceToolchain = { ...toolchain, compiler: 'clang-21' };
  const a = rel('build-rel-a');
  const b = main('build-main-2');
  const [ra, rb] = await Promise.all([
    publishLayer(a, { layer: 'compile', namespace: 'ns/shared/deps', commit, toolchain: raceToolchain, inputs, files: layerFiles }),
    publishLayer(b, { layer: 'compile', namespace: 'ns/shared/deps', commit, toolchain: raceToolchain, inputs, files: layerFiles }),
  ]);
  console.log(`   entry A#${ra.sealed.entryId} idempotent=${ra.sealed.idempotent}; entry B#${rb.sealed.entryId} idempotent=${rb.sealed.idempotent}`);

  console.log('8. Corrupt a shared blob on disk => lookups quarantine it, never serve it');
  const sharedKey = shared.begin.cacheKey;
  const entryRow = app.service.db.prepare('SELECT * FROM entries WHERE cache_key = ?').get(sharedKey);
  const file = app.service.blobs.finalPath(JSON.parse(entryRow.manifest)[0].digest);
  await fs.writeFile(file, 'tampered');
  const corruptHit = await stranger('build-fork-6').lookup({ layer: 'compile', commit, toolchain, inputs });
  console.log(`   hit=${corruptHit.hit} considered=${corruptHit.considered.map((c) => `${c.namespace}:${c.reason}`).join(', ')}`);
  const after = app.service.db.prepare('SELECT quarantined_at, quarantine_reason FROM entries WHERE id = ?').get(entryRow.id);
  console.log(`   entry #${entryRow.id} quarantined=${after.quarantined_at ? after.quarantine_reason : 'no'}`);

  console.log('\nOpen the run page:');
  console.log(`   ${app.baseUrl}/entries/1`);
  console.log(`   ${app.baseUrl}/runs/build-fork-1`);
  console.log(`   ${app.baseUrl}/`);

  // Keep the server up so the operator can browse; Ctrl-C ends the demo.
  console.log('\n(demo server running; press Ctrl-C to stop)');
  process.on('SIGINT', async () => {
    await app.close();
    process.exit(0);
  });
}

function sha(s) {
  return createHash('sha256').update(s).digest('hex');
}

async function cancel(app, buildId, reason) {
  const token = await app.service.tokens.issue({ label: 'operator-' + Math.random(), role: 'admin', branch: null });
  const client = new Client({ baseUrl: app.baseUrl, token, branch: 'contrib/experiment' });
  await client.json('POST', `/v1/builds/${buildId}/cancel`, { reason });
}

async function trace(app, hitId) {
  const db = app.service.db;
  const hit = db.prepare('SELECT * FROM hits WHERE id = ?').get(hitId);
  const entry = db.prepare('SELECT * FROM entries WHERE id = ?').get(hit.entry_id);
  const attempt = db.prepare('SELECT * FROM publish_attempts WHERE attempt_id = ?').get(entry.attempt_id);
  const build = db.prepare('SELECT * FROM builds WHERE build_id = ?').get(hit.build_id);
  return { hit, entry, attempt, build };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
