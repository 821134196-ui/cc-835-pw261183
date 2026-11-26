# stratum — local pipeline cache

A small, dependency-free artifact cache for CI pipelines that run on one
machine. It is built around three invariants:

1. **Trust is branch-scoped.** A trusted branch may publish shared layers;
   any branch may *read* shared layers and *write* only its own namespace.
2. **The key covers the toolchain and the real inputs.** A compile layer built
   by `clang-18.1` for `x86_64` from source tree A is never confused with the
   same commit built by `clang-17.0`, or with a different input set.
3. **A torn publish is invisible.** Concurrent builds, mid-build cancellation,
   dropped uploads and corrupted bytes never produce a layer another pipeline
   can hit. Publish is two-phase with a verified seal; reads re-verify.

Every hit is recorded with the entry it resolved, that entry's commit, the
publish attempt that produced it, and the principal that published it — so the
run page can walk a build → hit → entry → publisher chain.

## Requirements

Node.js ≥ 22.5 (uses built-in `node:sqlite`). No npm dependencies.

```
npm start          # serve on :8787 with data in ./.stratum
npm test           # integration tests over the real HTTP API
npm run demo       # walk through all the safety properties, then serve
npm run seed       # populate a data dir with fixture layers/runs
```

On first start against an empty data dir the server mints an `operator` (admin)
token and prints it once. Only its SHA-256 is stored, so save it then: it is the
principal you use to issue branch-bound pipeline tokens via `POST /v1/tokens`.

## Concepts

### Namespaces and trust

| Namespace                 | Read                     | Write                                  |
|---------------------------|--------------------------|----------------------------------------|
| `ns/shared/<name>`        | every authenticated branch | only trusted branches, only `maintainer`/`trusted`/`admin` roles |
| `ns/branch/<branch>`      | that branch only          | that branch only                        |

A branch counts as trusted if it is `main`, starts with `release/`, or is listed
in `trustedBranches` (see `Policy` in `src/policy.js`). A token may be *bound*
to a branch; presenting it with a different branch in `X-Stratum-Branch` is a
401 rather than a silent identity switch. That is what stops a stranger from
reading another branch's namespace.

Publishing into `ns/shared` also requires a `reason` on the publish, so a
shared layer always carries a human justification.

### Cache key

```
sha256( schema | layer | commit | toolchain | inputs )
```

- `toolchain` and `inputs` are canonicalised (key-order independent, sorted,
  type-tagged), so reordering a JSON object does not change the key.
- `inputs` values may be scalars or arrays of scalars; arrays are ordered.
- The key is deliberately **not** derived from the artifact bytes: the key is
  computed *before* the build so a lookup can happen; the artifact digest is
  the integrity proof of the value stored under that key.
- A layer is part of the key, so a `compile` layer cannot collide with a `test`
  layer from the same commit.

A client may send `cacheKey` on `begin`; if it disagrees with the server-derived
key the publish is rejected, which catches client/server drift before any bytes
are uploaded.

### Two-phase publish

```
POST /v1/publish            -> begin: lock manifest, get per-file upload URLs
PUT  /v1/publish/:id/upload -> one file per request, streamed + hashed
POST /v1/publish/:id/seal   -> all files present & verified -> atomic commit
```

`begin` locks the exact file list (`name`, `size`, `sha256`) plus toolchain and
inputs. Each upload is streamed into a staging file and re-hashed server-side;
a mismatch **poisons the whole attempt** (you may not cherry-pick one good file
out of a bad layer) and the attempt is marked `abandoned`.

`seal` re-checks, *inside one `BEGIN IMMEDIATE` SQLite transaction*: the attempt
is still open and unexpired, the build was not cancelled, the principal is
still permitted (a token revoked between upload and seal cannot publish), and
every locked file arrived with matching bytes. Only then are entry rows
inserted. An attempt that never seals has no entry, so no reader can observe a
partial layer.

Concurrency: two builds publishing the same key to the same namespace race in
the transaction; the first commits, the second either resolves to the same
entry (idempotent, same bytes) or fails loudly with `409` and the existing
entry's digest, commit and publisher (different bytes). A branch may publish a
*diverged* copy of a key into its own namespace; that is recorded as
`divergedFrom` rather than silently shadowing.

### Reads re-verify

A lookup walks readable candidates in priority order (own branch namespace
first, then shared), and for each candidate checks the stored manifest against
its recorded digest and every member blob against its digest. A failed check
**quarantines** the entry and records a verification failure; it is skipped for
every future pipeline and never served (the archive endpoint refuses it too).
Damage is visible on the run page as a `verification_failed` miss reason, never
as a silent "no cache".

### Provenance

Every hit row stores the build, branch, entry id, namespace, commit, and the
hit's principal. The entry stores the publish attempt, publisher principal,
role, branch, reason, toolchain and inputs. Pages:

- `/` — overview, recent layers and runs, and a build→hit→entry→publisher chain
- `/entries/:id` — the entry, its files, toolchain/inputs preimage, every
  version of the same key, and the runs that hit it
- `/runs/:buildId` — every lookup (hit or miss, with reasons) and every publish
  attempt from that run

## API

All `/v1` routes need `Authorization: Bearer <token>`. Write/lookup routes need
`X-Stratum-Branch` (or `branch` in the body); lookup and publish need
`X-Stratum-Build` (or `buildId`).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/builds` | register a build |
| `POST` | `/v1/builds/:id/cancel` | cancel; open publish attempts are abandoned |
| `POST` | `/v1/lookup` | layer / commit / toolchain / inputs → hit or miss |
| `POST` | `/v1/publish` | begin publish; returns upload URLs |
| `PUT` | `/v1/publish/:id/upload?name=…` | upload one file (raw body + `Content-Length`) |
| `POST` | `/v1/publish/:id/seal` | atomically commit |
| `POST` | `/v1/publish/:id/abort` | abandon an attempt |
| `GET` | `/v1/entries/:id` | entry + full provenance |
| `GET` | `/v1/entries/:id/archive` | manifest (refuses quarantined entries) |
| `GET` | `/v1/blobs/sha256:…` | one verified member blob |
| `POST` / `GET` | `/v1/tokens` | admin: issue / list principals |
| `DELETE` | `/v1/tokens/:labelOrFingerprint` | admin: revoke || `GET` | `/health` | liveness |

### CLI

```
node bin/stratum.js serve --data .stratum --port 8787
node bin/stratum.js pull  --base URL --token $T --branch main --build $B \
     --layer compile --commit $SHA --toolchain tc.json --inputs in.json --out ./layer
node bin/stratum.js push  ... --dir ./layer --namespace ns/shared/deps [--reason "…"]
node bin/stratum.js verify     --data .stratum     # re-hash every stored blob
node bin/stratum.js storage-gc --data .stratum     # drop unreferenced blobs
```

`pull` exits `0` on a hit and `1` on a miss, so it composes with
`if stratum pull; then use-cache; else build; fi`.

## Toolchain axes your pipeline should send

The server hashes whatever toolchain map it is given. If your pipeline omits an
axis that can change the output, two different toolchains will share a key —
so send at minimum:

- compiler/linker identity and exact version (`clang-18.1.3`)
- target triple / architecture (`x86_64-linux-gnu`)
- runtime or SDK version the layer is built against (`node-24.22`)
- build system version if it affects output (`cmake-3.28`)
- container image digest, if you build in a container
- relevant environment flags (`CFLAGS`, `RUSTFLAGS`, `GOFLAGS`)

Anything that is not captured in the toolchain map or the inputs map is simply
not part of the key; treat the two maps as the complete description of "how to
reproduce this layer".

## Layout

```
src/
  cachekey.js   canonical key derivation, manifest hashing
  blobstore.js  content-addressed staging → verify → adopt, GC
  publish.js    begin / upload / seal / abandon, cancellation, races
  lookup.js     candidate selection, verification, quarantine, hit recording
  policy.js     namespace forms + role rules
  auth.js       tokens, branch binding, build context
  db.js         schema (node:sqlite, WAL, IMMEDIATE transactions)
  pages.js      run / entry / overview pages
  server.js     HTTP routes
bin/            serve + pipeline CLI
test/           integration tests over the real HTTP API
scripts/        demo and seed fixtures
```
