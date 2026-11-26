import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { boot } from '../src/app.js';
import { createService } from '../src/service.js';
import { Client } from '../src/client.js';

/**
 * Command-line runner for a real pipeline:
 *
 *   node bin/stratum.js pull --base URL --token $T \
 *        --branch main --build b-42 --layer compile --commit $SHA \
 *        --toolchain tc.json --inputs in.json --out ./layer
 *   node bin/stratum.js push ...same... --dir ./layer --namespace ns/shared/deps
 *   node bin/stratum.js serve --data .stratum --port 8787
 *   node bin/stratum.js verify --data .stratum
 *   node bin/stratum.js storage-gc --data .stratum
 *
 * `pull` exits 0 on a hit (and writes the files) and 1 on a miss, which makes
 * it usable as `if stratum pull; then use-cache; else build; fi`.
 */

const argv = process.argv.slice(2);
const cmd = argv.shift();
const flags = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const key = a.slice(2);
  const next = argv[i + 1];
  if (next !== undefined && !next.startsWith('--')) {
    flags[key] = next;
    i++;
  } else {
    flags[key] = true;
  }
}

function need(name) {
  const v = flags[name];
  if (v === undefined || v === true || v === '') {
    console.error(`stratum ${cmd}: missing --${name}`);
    process.exit(2);
  }
  return v;
}

const readJson = async (p) => (p ? JSON.parse(await fs.readFile(p, 'utf8')) : {});

async function main() {
  if (cmd === 'serve') {
    const app = await boot({ dataDir: flags.data, port: Number(flags.port ?? 8787) });
    console.log(`stratum listening on ${app.baseUrl}`);
    if (app.service.operatorToken) {
      console.log(
        `operator token (shown once, store it now): ${app.service.operatorToken}\n` +
          'use it as: Authorization: Bearer <token>',
      );
    }
    return;
  }

  if (cmd === 'verify' || cmd === 'storage-gc') {
    const dataDir = need('data');
    const svc = await createService({ dataDir });
    try {
      if (cmd === 'storage-gc') {
        const live = svc.db
          .prepare('SELECT manifest FROM entries WHERE quarantined_at IS NULL')
          .all()
          .flatMap((r) => JSON.parse(r.manifest).map((f) => f.digest));
        const r = await svc.blobs.gc(live);
        console.log(`reclaimed ${r.removed} blob(s), kept ${r.kept}`);
      } else {
        let bad = 0;
        let checked = 0;
        for (const e of svc.db.prepare('SELECT id, manifest FROM entries').all()) {
          for (const f of JSON.parse(e.manifest)) {
            checked++;
            const proof = await svc.blobs.verify(f.digest);
            if (!proof.ok) {
              bad++;
              console.log(`BAD entry#${e.id} ${f.name}: ${proof.reason}`);
            }
          }
        }
        console.log(`verified ${checked} blob(s) across entries: ${bad} bad`);
        process.exitCode = bad ? 1 : 0;
      }
    } finally {
      await svc.close();
    }
    return;
  }

  if (cmd !== 'pull' && cmd !== 'push') {
    console.error('usage: stratum <pull|push|serve|verify|storage-gc> [flags]');
    process.exit(2);
  }

  const base = flags.base ?? process.env.STRATUM_URL ?? 'http://127.0.0.1:8787';
  const token = flags.token ?? process.env.STRATUM_TOKEN ?? need('token');
  const branch = need('branch');
  const buildId = flags.build ?? `cli-${Date.now()}`;
  const layer = need('layer');
  const commit = need('commit');
  const toolchain = await readJson(flags.toolchain);
  const inputs = await readJson(flags.inputs);
  const c = new Client({ baseUrl: base, token, branch, buildId });

  if (cmd === 'pull') {
    const r = await c.lookup({ layer, commit, toolchain, inputs });
    if (flags.json) console.log(JSON.stringify(r, null, 2));
    if (!r.hit) {
      console.log(`MISS ${r.cacheKey}`);
      process.exitCode = 1;
      return;
    }
    if (flags.out) {
      await fs.mkdir(flags.out, { recursive: true });
      for (const f of r.files) {
        const res = await fetch(`${base}${f.url}?branch=${encodeURIComponent(branch)}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`fetch ${f.name}: HTTP ${res.status}`);
        const dest = path.join(flags.out, ...f.name.split('/'));
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, Buffer.from(await res.arrayBuffer()));
      }
    }
    console.log(
      `HIT ${r.cacheKey} entry=#${r.entry.id} ns=${r.entry.namespace} ` +
        `commit=${r.entry.commit.slice(0, 10)} publisher=${r.entry.publisher.principal}`,
    );
    return;
  }

  // push
  const dir = need('dir');
  const namespace = need('namespace');
  const files = [];
  for (const rel of await walk(dir)) {
    const bytes = await fs.readFile(path.join(dir, rel));
    files.push({
      name: rel,
      size: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      bytes,
    });
  }
  const begin = await c.beginPublish({
    layer,
    namespace,
    commit,
    toolchain,
    inputs,
    files: files.map(({ name, size, digest }) => ({ name, size, digest })),
    reason: flags.reason,
  });
  for (const f of files) await c.upload(begin.attemptId, f.name, f.bytes);
  const sealed = await c.seal(begin.attemptId);
  if (flags.json) console.log(JSON.stringify({ begin, sealed }, null, 2));
  console.log(
    `PUSHED entry=#${sealed.entryId} key=${sealed.cacheKey} idempotent=${sealed.idempotent}` +
      (sealed.divergedFrom ? ` diverges-from=#${sealed.divergedFrom.entryId}` : ''),
  );
}

async function walk(dir, prefix = '') {
  const out = [];
  for (const e of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(dir, rel)));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

main().catch((err) => {
  console.error(err.body ? JSON.stringify(err.body) : err.message ?? err);
  process.exit(1);
});
