import fs from 'node:fs/promises';
import path from 'node:path';

import { boot } from '../src/app.js';
import { Client, publishLayer } from '../src/client.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

const dataDir = arg('data', path.join(process.cwd(), '.stratum'));

const TOOLCHAINS = [
  { compiler: 'clang-18.1', target: 'x86_64-linux-gnu', runtime: 'node-24.22' },
  { compiler: 'clang-17.0', target: 'x86_64-linux-gnu', runtime: 'node-24.22' },
];
const COMMITS = ['a1b2c3d4e5f60718', 'b7c8d9e0f1a2b345', 'c3d4e5f6a7b8c901'];
const INPUTS = [
  { sourceTree: 'sha256:1111', flags: '-O2' },
  { sourceTree: 'sha256:2222', flags: '-O2' },
];

async function main() {
  const app = await boot({ dataDir, port: 0 });
  const trusted = await app.service.tokens.issue({ label: 'ci-main', role: 'maintainer', branch: 'main' });
  const stranger = await app.service.tokens.issue({ label: 'ci-fork', role: 'stranger', branch: 'contrib/fork' });

  let n = 0;
  for (const commit of COMMITS) {
    for (let t = 0; t < TOOLCHAINS.length; t++) {
      for (let i = 0; i < INPUTS.length; i++) {
        n++;
        if (n > 6) continue;
        const buildId = `seed-build-${n}`;
        const c = new Client({ baseUrl: app.baseUrl, token: trusted, branch: 'main', buildId });
        try {
          await publishLayer(c, {
            layer: 'compile',
            namespace: 'ns/shared/deps',
            commit,
            toolchain: TOOLCHAINS[t],
            inputs: INPUTS[i],
            files: {
              [`bin/${commit.slice(0, 6)}-${t}.o`]: `object ${commit} ${t} ${i}`,
              'meta.json': JSON.stringify({ commit, toolchain: t, inputs: i }),
            },
            reason: `seed fixture ${n}`,
          });
        } catch (err) {
          console.error(`seed ${buildId} failed: ${err.message}`);
        }
      }
    }
  }

  // A stranger branch also publishes its own experimental layer.
  const fork = new Client({ baseUrl: app.baseUrl, token: stranger, branch: 'contrib/fork', buildId: 'seed-fork' });
  await publishLayer(fork, {
    layer: 'compile',
    namespace: 'ns/branch/contrib/fork',
    commit: COMMITS[0],
    toolchain: TOOLCHAINS[1],
    inputs: INPUTS[0],
    files: { 'fork-experiment.log': 'stranger scratch layer' },
  });

  // And a few lookups so the run page has hits/misses to show.
  for (let i = 1; i <= 3; i++) {
    const c = new Client({ baseUrl: app.baseUrl, token: stranger, branch: 'contrib/fork', buildId: `seed-read-${i}` });
    await c.lookup({ layer: 'compile', commit: COMMITS[0], toolchain: TOOLCHAINS[0], inputs: INPUTS[0] });
  }
  const c4 = new Client({ baseUrl: app.baseUrl, token: stranger, branch: 'contrib/fork', buildId: 'seed-read-miss' });
  await c4.lookup({ layer: 'compile', commit: COMMITS[2], toolchain: TOOLCHAINS[0], inputs: INPUTS[1] });

  console.log(`seeded ${dataDir}`);
  await app.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
