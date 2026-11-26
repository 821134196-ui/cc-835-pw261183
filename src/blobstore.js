import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { HttpError } from './errors.js';

const HEX_RE = /^[0-9a-f]{64}$/;

export const DEFAULT_MAX_BLOB = 512 * 1024 * 1024;

export function isDigest(value) {
  return typeof value === 'string' && value.startsWith('sha256:') && HEX_RE.test(value.slice(7));
}

/**
 * Content-addressed blob store.
 *
 * Bytes are staged under a random name and only linked into their
 * content-addressed path after the byte count and SHA-256 agree. Readers
 * therefore only ever see complete blobs; a torn or mismatched upload has no
 * address.
 *
 * An abandoned attempt's staged temp file is deleted, but its already-verified
 * blob stays in the CAS: blobs are shared across entries and attempts (that is
 * the point of content addressing). Reclaiming them is `gc()`'s job, which
 * works from the entries table.
 */
export class BlobStore {
  constructor(root, { maxBlobBytes = DEFAULT_MAX_BLOB, verifyOnRead = true } = {}) {
    this.root = path.resolve(root);
    this.staging = path.join(this.root, '.staging');
    this.maxBlobBytes = maxBlobBytes;
    this.verifyOnRead = verifyOnRead;
    this.verified = new Map(); // digest -> `${size}:${mtimeMs}` proof memo
    this.stagingAgeMs = 60_000;
  }

  async init() {
    await fs.mkdir(path.join(this.root, 'sha256'), { recursive: true });
    await fs.mkdir(this.staging, { recursive: true });
    await this.cleanStaging();
  }

  /** Remove staging files older than `stagingAgeMs` (dead uploads). */
  async cleanStaging(nowMs = Date.now()) {
    const entries = await fs.readdir(this.staging).catch(() => []);
    let removed = 0;
    for (const f of entries) {
      const p = path.join(this.staging, f);
      try {
        const st = await fs.stat(p);
        if (nowMs - st.mtimeMs > this.stagingAgeMs) {
          await fs.rm(p, { force: true });
          removed++;
        }
      } catch {
        /* raced away */
      }
    }
    return removed;
  }

  finalPath(digest) {
    const hex = digest.slice(7);
    return path.join(this.root, 'sha256', hex.slice(0, 2), hex);
  }

  stagingPath(token) {
    return path.join(this.staging, token);
  }

  newStagingToken() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}.part`;
  }

  async stat(digest) {
    if (!isDigest(digest)) return null;
    try {
      const st = await fs.stat(this.finalPath(digest));
      return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
    } catch {
      return null;
    }
  }

  async ingest(source, { declaredDigest, declaredSize, maxBytes = this.maxBlobBytes } = {}) {
    const token = this.newStagingToken();
    const target = this.stagingPath(token);
    const handle = await fs.open(target, 'wx');
    const hash = createHash('sha256');
    let size = 0;
    let tooLarge = false;

    const meter = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > maxBytes) {
          tooLarge = true;
          cb(new HttpError(413, 'payload_too_large', `Blob exceeds ${maxBytes} bytes`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    try {
      await pipeline(source, meter, handle.createWriteStream());
    } catch (err) {
      await fs.rm(target, { force: true }).catch(() => {});
      if (tooLarge) throw new HttpError(413, 'payload_too_large', `Blob exceeds ${maxBytes} bytes`);
      throw err;
    }

    if (declaredSize != null && Number(declaredSize) !== size) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw new HttpError(400, 'size_mismatch', `Declared ${declaredSize} bytes, received ${size}`, {
        declaredSize: Number(declaredSize),
        receivedSize: size,
      });
    }

    const digest = `sha256:${hash.digest('hex')}`;
    if (declaredDigest && declaredDigest !== digest) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw new HttpError(422, 'digest_mismatch', 'Uploaded bytes do not match declared digest', {
        declared: declaredDigest,
        actual: digest,
      });
    }

    await this.adopt(token, digest, size);
    return { digest, size };
  }

  /** Move a verified staging file into its content address. Idempotent. */
  async adopt(token, digest, size) {
    if (!isDigest(digest)) throw new HttpError(400, 'bad_digest', 'Invalid digest');
    const from = this.stagingPath(token);
    const to = this.finalPath(digest);
    await fs.mkdir(path.dirname(to), { recursive: true });
    const existing = await this.stat(digest);
    if (existing) {
      await fs.rm(from, { force: true }).catch(() => {});
      if (existing.size !== size) {
        throw new HttpError(500, 'blob_corrupt', 'Existing blob has a different size', { digest });
      }
      return;
    }
    await fs.rename(from, to);
  }

  async discard(token) {
    if (!token) return;
    await fs.rm(this.stagingPath(token), { force: true }).catch(() => {});
  }

  /**
   * Verify a published blob. Cheap in the steady state: the proof is memoised
   * against (size, mtime). Any mismatch or missing file is a hard failure -
   * callers must record it and treat it as a miss.
   */
  async verify(digest) {
    const st = await this.stat(digest);
    if (!st) return { ok: false, reason: 'missing' };
    const memo = this.verified.get(digest);
    if (memo === `${st.size}:${st.mtimeMs}`) return { ok: true, size: st.size };

    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of createReadStream(this.finalPath(digest))) {
        size += chunk.length;
        hash.update(chunk);
      }
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    const actual = `sha256:${hash.digest('hex')}`;
    if (size !== st.size || actual !== digest) {
      this.verified.delete(digest);
      return { ok: false, reason: 'digest_mismatch', actual, size };
    }
    this.verified.set(digest, `${st.size}:${st.mtimeMs}`);
    return { ok: true, size };
  }

  async openVerified(digest) {
    if (this.verifyOnRead) {
      const proof = await this.verify(digest);
      if (!proof.ok) {
        throw new HttpError(500, 'blob_corrupt', 'Stored blob failed verification', {
          digest,
          reason: proof.reason,
        });
      }
    }
    const st = await this.stat(digest);
    if (!st) throw new HttpError(404, 'blob_missing', 'Blob is not stored');
    return { stream: createReadStream(this.finalPath(digest)), size: st.size };
  }

  /**
   * Delete blobs not in `referencedDigests`. Returns {removed, kept}.
   * A damaged blob that was quarantined is also reclaimed: with no live
   * reference, no pipeline can legitimately expect those bytes.
   */
  async gc(referencedDigests) {
    const keep = new Set(referencedDigests);
    let removed = 0;
    let kept = 0;
    const root = path.join(this.root, 'sha256');
    const shards = await fs.readdir(root).catch(() => []);
    for (const shard of shards) {
      const dir = path.join(root, shard);
      const names = await fs.readdir(dir).catch(() => []);
      for (const hex of names) {
        const digest = `sha256:${hex}`;
        if (keep.has(digest)) {
          kept++;
          continue;
        }
        await fs.rm(path.join(dir, hex), { force: true }).catch(() => {});
        this.verified.delete(digest);
        removed++;
      }
    }
    return { removed, kept };
  }
}
