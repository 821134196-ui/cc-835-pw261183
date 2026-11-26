import { notFound } from './errors.js';

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const fmtTime = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '—');
const fmtBytes = (n) => {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
};
const shortKey = (k) => (k ? k.slice(0, 12) + '…' : '—');
const shortCommit = (c) => (c ? c.slice(0, 10) : '—');

function page({ title, body, active = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · stratum</title>
<style>
  :root {
    color-scheme: light;
    --surface-1: #fcfcfb;
    --page: #f9f9f7;
    --text-primary: #0b0b0b;
    --text-secondary: #52514e;
    --muted: #898781;
    --grid: #e1e0d9;
    --baseline: #c3c2b7;
    --border: rgba(11,11,11,0.10);
    --series-1: #2a78d6;
    --series-2: #eb6834;
    --good: #0ca30c;
    --warning: #fab219;
    --serious: #ec835a;
    --critical: #d03b3b;
    --ok-text: #006300;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root:where(:not([data-theme="light"])) {
      color-scheme: dark;
      --surface-1: #1a1a19;
      --page: #0d0d0d;
      --text-primary: #f0efec;
      --text-secondary: #c3c2b7;
      --muted: #898781;
      --grid: #2c2c2a;
      --baseline: #383835;
      --border: rgba(255,255,255,0.10);
      --series-1: #3987e5;
      --series-2: #d95926;
      --ok-text: #0ca30c;
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --surface-1: #1a1a19;
    --page: #0d0d0d;
    --text-primary: #f0efec;
    --text-secondary: #c3c2b7;
    --muted: #898781;
    --grid: #2c2c2a;
    --baseline: #383835;
    --border: rgba(255,255,255,0.10);
    --series-1: #3987e5;
    --series-2: #d95926;
    --ok-text: #0ca30c;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--page);
    color: var(--text-primary);
    font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  a { color: var(--series-1); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 24px 20px 56px; }
  header.top { display: flex; align-items: baseline; gap: 16px; flex-wrap: wrap; margin-bottom: 8px; }
  .brand { font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }
  .brand .dot { color: var(--series-1); }
  .sub { color: var(--text-secondary); font-size: 13px; }
  nav.tabs { display: flex; gap: 4px; margin: 20px 0 24px; border-bottom: 1px solid var(--grid); }
  nav.tabs a {
    padding: 8px 12px; color: var(--text-secondary); border-bottom: 2px solid transparent;
    margin-bottom: -1px; font-size: 13px;
  }
  nav.tabs a[aria-current="page"] { color: var(--text-primary); border-bottom-color: var(--series-1); text-decoration: none; }
  .card {
    background: var(--surface-1); border: 1px solid var(--border); border-radius: 10px;
    padding: 18px 20px; margin-bottom: 16px;
  }
  .card h2 { font-size: 14px; font-weight: 600; margin: 0 0 12px; color: var(--text-secondary);
    text-transform: uppercase; letter-spacing: 0.04em; }
  .card h2.ident { font-size: 17px; font-weight: 600; color: var(--text-primary);
    text-transform: none; letter-spacing: -0.01em; margin-bottom: 14px; }
  .grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .stat { background: var(--surface-1); border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; }
  .stat .label { color: var(--text-secondary); font-size: 12px; }
  .stat .value { font-size: 28px; font-weight: 600; letter-spacing: -0.02em; margin-top: 4px; }
  .stat .note { color: var(--muted); font-size: 12px; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  thead th {
    text-align: left; font-weight: 500; color: var(--muted); font-size: 11px;
    text-transform: uppercase; letter-spacing: 0.05em; padding: 8px 10px;
    border-bottom: 1px solid var(--grid);
  }
  tbody td { padding: 9px 10px; border-bottom: 1px solid var(--grid); vertical-align: top; }
  tbody tr:last-child td { border-bottom: none; }
  .mono { font-family: var(--mono); font-size: 12px; }
  .nowrap { white-space: nowrap; }
  .num { font-variant-numeric: tabular-nums; text-align: right; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px;
    font-size: 11px; font-weight: 500; border: 1px solid var(--border); color: var(--text-secondary);
    white-space: nowrap;
  }
  .pill .ic { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); }
  .pill.hit { color: var(--ok-text); }
  .pill.hit .ic { background: var(--good); }
  .pill.miss { color: var(--serious); }
  .pill.miss .ic { background: var(--serious); }
  .pill.skip { color: var(--critical); }
  .pill.skip .ic { background: var(--critical); }
  .kv { display: grid; grid-template-columns: 180px 1fr; gap: 8px 16px; font-size: 13px; }
  .kv .k { color: var(--muted); }
  .kv .v { color: var(--text-primary); word-break: break-word; }
  .chain { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 13px; }
  .chain .box { background: var(--surface-1); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; }
  .chain .arrow { color: var(--muted); }
  .muted { color: var(--muted); }
  .secondary { color: var(--text-secondary); }
  .foot { color: var(--muted); font-size: 12px; margin-top: 32px; }
  .empty { color: var(--muted); padding: 20px 0; }
  .banner {
    border: 1px solid var(--critical); background: color-mix(in srgb, var(--critical) 7%, transparent);
    border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; font-size: 13px; line-height: 1.6;
  }
  .banner .pill { margin-right: 6px; vertical-align: 1px; }
  .bar { height: 6px; background: var(--grid); border-radius: 3px; overflow: hidden; }
  .bar > span { display: block; height: 100%; background: var(--series-1); border-radius: 3px; }
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <span class="brand">stratum<span class="dot">/</span>cache</span>
    <span class="sub">local pipeline cache</span>
  </header>
  <nav class="tabs">
    <a href="/" ${active === 'home' ? 'aria-current="page"' : ''}>Overview</a>
    <a href="/#builds" ${active === 'builds' ? 'aria-current="page"' : ''}>Runs</a>
    <a href="/#entries" ${active === 'entries' ? 'aria-current="page"' : ''}>Layers</a>
  </nav>
  ${body}
  <div class="foot">stratum — every hit is traceable to its entry, its publisher and the publish attempt that created it.</div>
</div>
</body>
</html>`;
}

export function renderHome(db) {
  const namespaces = db.prepare('SELECT * FROM namespaces ORDER BY ns').all();
  const entries = db.prepare(
    `SELECT e.*, n.ns AS namespace FROM entries e JOIN namespaces n ON n.id = e.namespace_id
     ORDER BY e.created_at DESC LIMIT 20`,
  ).all();
  const builds = db.prepare('SELECT * FROM builds ORDER BY started_at DESC LIMIT 20').all();
  const counts = db
    .prepare('SELECT (SELECT COUNT(*) FROM hits) h, (SELECT COUNT(*) FROM misses) m, (SELECT COUNT(*) FROM entries) e, (SELECT COUNT(*) FROM verification_failures) v')
    .get();
  const hits = Number(counts.h ?? 0);
  const misses = Number(counts.m ?? 0);
  const rate = hits + misses > 0 ? `${Math.round((hits / (hits + misses)) * 100)}%` : '—';

  const recentHits = db
    .prepare(
      `SELECT hi.*, e.commit_sha AS entry_commit, e.principal AS publisher,
              e.role AS publisher_role, e.attempt_id
       FROM hits hi JOIN entries e ON e.id = hi.entry_id ORDER BY hi.created_at DESC LIMIT 12`,
    )
    .all();

  const body = `
  <div class="grid">
    <div class="stat"><div class="label">Hit rate</div><div class="value">${esc(rate)}</div>
      <div class="note">${hits} hits · ${misses} misses</div></div>
    <div class="stat"><div class="label">Published layers</div><div class="value">${Number(counts.e ?? 0)}</div>
      <div class="note">across ${namespaces.length} namespaces</div></div>
    <div class="stat"><div class="label">Verification failures</div><div class="value">${Number(counts.v ?? 0)}</div>
      <div class="note">quarantined entries, never served</div></div>
  </div>

  <div class="card">
    <h2>One hit, traced back to its publisher</h2>
    <div class="grid" style="grid-template-columns: 1fr;">
      ${recentHits.length === 0 ? '<div class="empty">No hits recorded yet.</div>' : recentHits.map((h) => `
      <div class="chain">
        <span class="box"><span class="muted">build</span> <a class="mono" href="/runs/${esc(h.build_id)}">${esc(h.build_id)}</a></span>
        <span class="arrow">→</span>
        <span class="box"><span class="muted">hit on</span> <a class="mono" href="/entries/${h.entry_id}">${esc(shortKey(h.cache_key))}</a></span>
        <span class="arrow">→</span>
        <span class="box"><span class="muted">commit</span> <span class="mono">${esc(shortCommit(h.entry_commit))}</span></span>
        <span class="arrow">→</span>
        <span class="box"><span class="muted">published by</span> ${esc(h.publisher ?? '—')} <span class="muted">(${esc(h.publisher_role ?? '—')})</span><br>
          <span class="muted">attempt</span> <span class="mono">${esc(h.attempt_id ?? '—')}</span></span>
      </div>`).join('')}
    </div>
  </div>

  <div class="card" id="entries">
    <h2>Recently published layers</h2>
    ${entries.length === 0 ? '<div class="empty">No layers published yet.</div>' : `
    <table>
      <thead><tr><th>Key</th><th>Layer</th><th>Namespace</th><th>Commit</th><th>Publisher</th><th class="num">Size</th><th>Published</th></tr></thead>
      <tbody>
      ${entries.map((e) => `
        <tr>
          <td><a class="mono" href="/entries/${e.id}">${esc(shortKey(e.cache_key))}</a></td>
          <td>${esc(e.layer)}</td>
          <td class="mono">${esc(e.namespace)}</td>
          <td class="mono">${esc(shortCommit(e.commit_sha))}</td>
          <td>${esc(e.principal ?? '—')} <span class="pill">${esc(e.role ?? '—')}</span></td>
          <td class="num">${fmtBytes(e.size)}</td>
          <td class="nowrap">${fmtTime(e.created_at)}</td>
        </tr>`).join('')}
      </tbody>
    </table>`}
  </div>

  <div class="card" id="builds">
    <h2>Recent runs</h2>
    ${builds.length === 0 ? '<div class="empty">No runs yet.</div>' : `
    <table>
      <thead><tr><th>Build</th><th>Branch</th><th>Started</th><th>Status</th><th class="num">Hits</th><th class="num">Misses</th></tr></thead>
      <tbody>
      ${builds.map((b) => {
        const hitsN = db.prepare('SELECT COUNT(*) c FROM hits WHERE build_id = ?').get(b.build_id).c;
        const missN = db.prepare('SELECT COUNT(*) c FROM misses WHERE build_id = ?').get(b.build_id).c;
        const status = b.cancelled_at
          ? '<span class="pill skip"><span class="ic"></span>cancelled</span>'
          : '<span class="pill hit"><span class="ic"></span>running</span>';
        return `<tr>
          <td><a class="mono" href="/runs/${esc(b.build_id)}">${esc(b.build_id)}</a></td>
          <td class="mono">${esc(b.branch)}</td>
          <td class="nowrap">${fmtTime(b.started_at)}</td>
          <td>${status}</td>
          <td class="num">${hitsN}</td>
          <td class="num">${missN}</td>
        </tr>`;
      }).join('')}
      </tbody>
    </table>`}
  </div>

  <div class="card">
    <h2>Namespaces</h2>
    <table>
      <thead><tr><th>Namespace</th><th>Kind</th><th>Owner</th><th class="num">Entries</th></tr></thead>
      <tbody>
      ${namespaces.map((n) => {
        const c = db.prepare('SELECT COUNT(*) c FROM entries WHERE namespace_id = ?').get(n.id).c;
        return `<tr><td class="mono">${esc(n.ns)}</td><td>${esc(n.kind)}</td>
          <td class="mono">${esc(n.owner ?? '—')}</td><td class="num">${c}</td></tr>`;
      }).join('')}
      </tbody>
    </table>
  </div>
  `;
  return page({ title: 'Overview', body, active: 'home' });
}

export function renderEntry(db, id) {
  const entry = db
    .prepare(
      `SELECT e.*, n.ns AS namespace FROM entries e JOIN namespaces n ON n.id = e.namespace_id WHERE e.id = ?`,
    )
    .get(id);
  if (!entry) throw notFound('Unknown entry');
  const attempt = db.prepare('SELECT * FROM publish_attempts WHERE attempt_id = ?').get(entry.attempt_id);
  const hits = db.prepare('SELECT * FROM hits WHERE entry_id = ? ORDER BY created_at DESC').all(id);
  const versions = db
    .prepare(
      `SELECT e.*, n.ns AS namespace FROM entries e JOIN namespaces n ON n.id = e.namespace_id
       WHERE e.layer = ? AND e.cache_key = ? ORDER BY e.created_at DESC`,
    )
    .all(entry.layer, entry.cache_key);
  const files = JSON.parse(entry.manifest);

  const vBad = entry.quarantined_at;
  const body = `
  <div class="card">
    <h2 class="ident">Layer ${esc(shortKey(entry.cache_key))}</h2>
    <div class="chain" style="margin-bottom:16px;">
      <span class="box"><span class="muted">layer</span> ${esc(entry.layer)}</span>
      <span class="arrow">/</span>
      <span class="box"><span class="muted">namespace</span> <span class="mono">${esc(entry.namespace)}</span></span>
      <span class="arrow">/</span>
      <span class="box"><span class="muted">commit</span> <span class="mono">${esc(shortCommit(entry.commit_sha))}</span></span>
      <span class="arrow">→</span>
      <span class="box"><span class="muted">publisher</span> ${esc(entry.principal ?? '—')} <span class="pill">${esc(entry.role ?? '—')}</span></span>
    </div>
    ${vBad ? `<div class="banner">
      <span class="pill skip"><span class="ic"></span>quarantined</span>
      <span class="secondary">failed re-verification: <span class="mono">${esc(entry.quarantine_reason)}</span> · since ${fmtTime(entry.quarantined_at)} · this layer is skipped by every lookup and will not be served</span>
    </div>` : ''}
    <div class="kv">
      <span class="k">Cache key</span><span class="v mono">${esc(entry.cache_key)}</span>
      <span class="k">Manifest digest</span><span class="v mono">${esc(entry.digest)}</span>
      <span class="k">Size</span><span class="v">${fmtBytes(entry.size)} · ${files.length} file${files.length === 1 ? '' : 's'}</span>
      <span class="k">Published</span><span class="v">${fmtTime(entry.created_at)} by <strong>${esc(entry.principal ?? '—')}</strong> (${esc(entry.role ?? '—')}), branch <span class="mono">${esc(entry.branch ?? '—')}</span></span>
      <span class="k">Reason</span><span class="v">${esc(entry.reason ?? '—')}</span>
      <span class="k">Publish attempt</span><span class="v mono">${esc(entry.attempt_id)}</span>
      ${attempt ? `<span class="k">Attempt state</span><span class="v">
        <span class="pill ${attempt.state === 'committed' ? 'hit' : 'skip'}"><span class="ic"></span>${esc(attempt.state)}</span>
        sealed ${fmtTime(attempt.sealed_at)} · deadline ${fmtTime(attempt.deadline_at)}</span>` : ''}
    </div>
  </div>

  <div class="card">
    <h2>Toolchain &amp; inputs (the cache key preimage)</h2>
    <div class="kv">
      <span class="k">Toolchain</span><span class="v mono">${esc(entry.toolchain)}</span>
      <span class="k">Inputs</span><span class="v mono">${esc(entry.inputs)}</span>
    </div>
  </div>

  <div class="card">
    <h2>Files</h2>
    <table>
      <thead><tr><th>Name</th><th class="num">Size</th><th>Digest</th></tr></thead>
      <tbody>
      ${files.map((f) => `<tr><td class="mono">${esc(f.name)}</td><td class="num">${fmtBytes(f.size)}</td>
        <td class="mono">${esc(f.digest.slice(0, 23))}…</td></tr>`).join('')}
      </tbody>
    </table>
  </div>

  <div class="card">
    <h2>Versions of this key</h2>
    <table>
      <thead><tr><th>Entry</th><th>Namespace</th><th>Commit</th><th>Publisher</th><th>Published</th><th>State</th></tr></thead>
      <tbody>
      ${versions.map((v) => `<tr>
        <td><a class="mono" href="/entries/${v.id}">#${v.id}</a>${v.id === entry.id ? ' <span class="muted">(this)</span>' : ''}</td>
        <td class="mono">${esc(v.namespace)}</td>
        <td class="mono">${esc(shortCommit(v.commit_sha))}</td>
        <td>${esc(v.principal ?? '—')}</td>
        <td class="nowrap">${fmtTime(v.created_at)}</td>
        <td>${v.quarantined_at ? '<span class="pill skip"><span class="ic"></span>quarantined</span>' : '<span class="pill hit"><span class="ic"></span>live</span>'}</td>
      </tr>`).join('')}
      </tbody>
    </table>
  </div>

  <div class="card">
    <h2>Runs that hit this layer (${hits.length})</h2>
    ${hits.length === 0 ? '<div class="empty">No hits recorded on this entry yet.</div>' : `
    <table>
      <thead><tr><th>Build</th><th>Branch</th><th>Principal</th><th class="num">Bytes read</th><th>When</th></tr></thead>
      <tbody>
      ${hits.map((h) => `<tr><td><a class="mono" href="/runs/${esc(h.build_id)}">${esc(h.build_id)}</a></td>
        <td class="mono">${esc(h.branch)}</td><td>${esc(h.principal ?? '—')}</td>
        <td class="num">${fmtBytes(h.bytes_saved)}</td><td class="nowrap">${fmtTime(h.created_at)}</td></tr>`).join('')}
      </tbody>
    </table>`}
  </div>
  `;
  return page({ title: `Entry #${entry.id}`, body, active: 'entries' });
}

export function renderBuild(db, buildId) {
  const build = db.prepare('SELECT * FROM builds WHERE build_id = ?').get(buildId);
  if (!build) throw notFound('Unknown build');
  const hits = db
    .prepare(
      `SELECT hi.*, e.commit_sha AS entry_commit, e.principal AS publisher, e.role AS publisher_role,
              e.attempt_id FROM hits hi JOIN entries e ON e.id = hi.entry_id
       WHERE hi.build_id = ? ORDER BY hi.created_at`,
    )
    .all(buildId);
  const misses = db
    .prepare('SELECT * FROM misses WHERE build_id = ? ORDER BY created_at')
    .all(buildId);
  const attempts = db
    .prepare('SELECT * FROM publish_attempts WHERE build_id = ? ORDER BY created_at')
    .all(buildId);

  const outcome = build.cancelled_at
    ? '<span class="pill skip"><span class="ic"></span>cancelled</span>'
    : '<span class="pill hit"><span class="ic"></span>running</span>';

  const body = `
  <div class="card">
    <h2 class="ident">Run ${esc(build.build_id)}</h2>
    <div class="kv">
      <span class="k">Branch</span><span class="v mono">${esc(build.branch)}</span>
      <span class="k">Principal</span><span class="v">${esc(build.principal ?? '—')} (${esc(build.role ?? '—')})</span>
      <span class="k">Started</span><span class="v">${fmtTime(build.started_at)}</span>
      <span class="k">Status</span><span class="v">${outcome}${build.cancelled_at ? ` · ${fmtTime(build.cancelled_at)} · ${esc(build.cancel_reason ?? '')}` : ''}</span>
    </div>
  </div>

  <div class="card">
    <h2>Cache lookups</h2>
    ${hits.length === 0 && misses.length === 0 ? '<div class="empty">No lookups recorded.</div>' : `
    <table>
      <thead><tr><th>Result</th><th>Layer</th><th>Key</th><th>Entry</th><th>Version (commit)</th><th>Publisher</th><th class="num">Bytes</th></tr></thead>
      <tbody>
      ${hits.map((h) => `<tr>
        <td><span class="pill hit"><span class="ic"></span>hit</span></td>
        <td>${esc(h.layer)}</td>
        <td class="mono nowrap">${esc(shortKey(h.cache_key))}</td>
        <td><a href="/entries/${h.entry_id}">#${h.entry_id}</a> <span class="muted mono">${esc(h.namespace)}</span></td>
        <td class="mono">${esc(shortCommit(h.entry_commit))}</td>
        <td>${esc(h.publisher ?? '—')} <span class="muted">${esc(h.publisher_role ?? '')}</span><br>
            <span class="muted mono" title="publish attempt">${esc(h.attempt_id ?? '—')}</span></td>
        <td class="num">${fmtBytes(h.bytes_saved)}</td>
      </tr>`).join('')}
      ${misses.map((m) => {
        let considered = [];
        try { considered = JSON.parse(m.considered ?? '[]'); } catch {}
        const absent = considered.every((c) => c.outcome === 'no_candidates');
        const skipped = considered.filter((c) => c.outcome !== 'chosen' && c.outcome !== 'no_candidates');
        return `<tr>
        <td><span class="pill miss"><span class="ic"></span>miss</span></td>
        <td>${esc(m.layer)}</td>
        <td class="mono nowrap">${esc(shortKey(m.cache_key))}</td>
        <td colspan="3" class="secondary">${skipped.length === 0
          ? (absent
              ? 'no entry for this key in any readable namespace'
              : 'no usable candidate: every readable candidate was skipped')
          : skipped.map((c) => `<span class="mono">${esc(c.namespace ?? '—')}</span>${c.entryId ? ` #${c.entryId}` : ''}: ${esc(c.reason)}${c.detail ? ` (${esc(c.detail)})` : ''}`).join('<br>')}</td>
        <td class="num">—</td>
      </tr>`;
      }).join('')}
      </tbody>
    </table>`}
  </div>

  <div class="card">
    <h2>Publish attempts</h2>
    ${attempts.length === 0 ? '<div class="empty">No publish attempts from this run.</div>' : `
    <table>
      <thead><tr><th>Attempt</th><th>Layer</th><th>Namespace</th><th>State</th><th>Files</th><th>Sealed</th></tr></thead>
      <tbody>
      ${attempts.map((a) => {
        const cls = a.state === 'committed' ? 'hit' : 'skip';
        return `<tr>
        <td class="mono">${esc(a.attempt_id)}</td>
        <td>${esc(a.layer)}</td>
        <td class="mono">${esc(a.namespace)}</td>
        <td><span class="pill ${cls}"><span class="ic"></span>${esc(a.state)}</span>
            ${a.reject_code ? `<span class="muted">${esc(a.reject_code)}</span>` : ''}</td>
        <td class="mono">${esc(a.manifest ? JSON.parse(a.manifest).length + ' locked' : '—')}</td>
        <td class="nowrap">${fmtTime(a.sealed_at)}</td>
      </tr>`;
      }).join('')}
      </tbody>
    </table>`}
  </div>
  `;
  return page({ title: `Run ${buildId}`, body, active: 'builds' });
}
