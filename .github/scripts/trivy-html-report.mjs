#!/usr/bin/env node
// -----------------------------------------------------------------------------
// Builds a self-contained HTML vulnerability report from a Trivy JSON report.
//
//   * findings grouped by severity: Critical, High, Medium, Low (+ Unknown)
//   * per finding: package, installed / fixed version, direct or transitive
//     (with the dependency chain from package-lock.json), how to fix
//   * accepted risk: findings suppressed by approved exceptions in
//     .trivyignore, with exception ID, expiry date and days left
//   * search and severity filters; no external assets (opens offline)
//
// Usage:
//   node trivy-html-report.mjs --report trivy-report.json --out report.html \
//        [--ignore .trivyignore] [--lock package-lock.json] [--pkg package.json]
// Optional env (set in GitHub Actions): GITHUB_REPOSITORY, GITHUB_SERVER_URL,
//   GITHUB_RUN_ID, GITHUB_SHA, REPORT_CONTEXT, REPORT_BRANCH, TRIVY_VERSION
// -----------------------------------------------------------------------------
import fs from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, all) => (cur.startsWith('--') ? [...acc, [cur.slice(2), all[i + 1]]] : acc), []),
);
if (!args.report || !args.out) {
  console.error('usage: trivy-html-report.mjs --report <trivy.json> --out <report.html> [--ignore .trivyignore] [--lock package-lock.json] [--pkg package.json]');
  process.exit(2);
}
const readJson = (p) => (p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const report = readJson(args.report);
if (!report) {
  console.error(`Trivy report not found: ${args.report}`);
  process.exit(1);
}
const lock = readJson(args.lock ?? 'package-lock.json');
const pkgJson = readJson(args.pkg ?? 'package.json');
const env = process.env;

// ---------- helpers ----------------------------------------------------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];
const major = (v) => parseInt(String(v).replace(/^[^\d]*/, ''), 10);
const isPrerelease = (v) => /-/.test(v);
const cmpVersion = (a, b) => {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? +x : x));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? +x : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] !== pb[i]) return typeof pa[i] === 'number' && typeof pb[i] === 'number' ? pa[i] - pb[i] : String(pa[i]).localeCompare(String(pb[i]));
  }
  return 0;
};
const today = new Date();

// ---------- approved exceptions (.trivyignore) -------------------------------
const exceptions = new Map();
const ignorePath = args.ignore ?? '.trivyignore';
if (fs.existsSync(ignorePath)) {
  let block = '-';
  for (const line of fs.readFileSync(ignorePath, 'utf8').split(/\r?\n/)) {
    const b = line.match(/^# (EXC-[A-Za-z0-9-]+)/);
    if (b) block = b[1];
    const e = line.match(/^([A-Za-z0-9-]+)(?:\s+exp:(\d{4}-\d{2}-\d{2}))?\s*$/);
    if (e && !line.startsWith('#')) exceptions.set(e[1], { id: block, expires: e[2] ?? null });
  }
}

// ---------- dependency chains from package-lock.json (v2/v3) ------------------
const directDeps = new Set(Object.keys({ ...pkgJson?.dependencies, ...pkgJson?.devDependencies, ...pkgJson?.optionalDependencies }));
const lockPkgs = lock?.packages ?? {};
const parentsOf = new Map(); // lock path -> Set(parent lock paths)
const resolvePath = (fromPath, name) => {
  // Node resolution: <from>/node_modules/<name>, then walk up the tree
  let base = fromPath;
  for (;;) {
    const candidate = (base ? `${base}/` : '') + `node_modules/${name}`;
    if (lockPkgs[candidate]) return candidate;
    if (!base) return null;
    const idx = base.lastIndexOf('/node_modules/');
    base = idx === -1 ? '' : base.slice(0, idx);
  }
};
for (const [path, meta] of Object.entries(lockPkgs)) {
  // dev dependencies only matter for the project root; nested packages never install theirs
  const deps = { ...meta.dependencies, ...meta.optionalDependencies, ...meta.peerDependencies, ...(path === '' ? meta.devDependencies : {}) };
  for (const name of Object.keys(deps)) {
    const child = resolvePath(path, name);
    if (!child) continue;
    if (!parentsOf.has(child)) parentsOf.set(child, new Set());
    parentsOf.get(child).add(path);
  }
}
const nameOf = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
function dependencyInfo(pkgName, version) {
  const paths = Object.keys(lockPkgs).filter((p) => p && nameOf(p) === pkgName && lockPkgs[p].version === version);
  if (!paths.length) return { direct: directDeps.has(pkgName), chains: [] };
  const chains = [];
  for (const start of paths) {
    // BFS upwards to the project root ("")
    const queue = [[start]];
    const seen = new Set([start]);
    while (queue.length && chains.length < 3) {
      const chain = queue.shift();
      const parents = parentsOf.get(chain[0]) ?? new Set();
      if (parents.has('')) {
        chains.push(chain.map(nameOf));
        continue;
      }
      for (const p of parents) if (!seen.has(p)) { seen.add(p); queue.push([p, ...chain]); }
    }
  }
  const unique = [...new Map(chains.map((c) => [c.join(' › '), c])).values()].sort((a, b) => a.length - b.length);
  return { direct: unique.some((c) => c.length === 1) || directDeps.has(pkgName), chains: unique.slice(0, 3) };
}

// ---------- normalise findings -------------------------------------------------
function normalise(v, suppression) {
  const dep = dependencyInfo(v.PkgName, v.InstalledVersion);
  const fixedList = (v.FixedVersion ?? '').split(',').map((s) => s.trim()).filter(Boolean).sort(cmpVersion);
  const stable = fixedList.filter((f) => !isPrerelease(f));
  const sameMajor = stable.filter((f) => major(f) === major(v.InstalledVersion));
  // lowest stable fix in a newer major, used when there is no same-major fix
  const nextMajor = stable.find((f) => major(f) > major(v.InstalledVersion)) ?? fixedList[0] ?? null;
  const cvss = Object.values(v.CVSS ?? {}).map((c) => c.V3Score ?? c.V40Score ?? c.V2Score).filter(Boolean);
  const ex = exceptions.get(v.VulnerabilityID);
  return {
    id: v.VulnerabilityID,
    severity: SEVERITIES.includes(v.Severity) ? v.Severity : 'UNKNOWN',
    pkg: v.PkgName,
    installed: v.InstalledVersion,
    fixed: fixedList,
    sameMajorFix: sameMajor[0] ?? null,
    nextMajorFix: nextMajor,
    title: v.Title ?? '',
    description: v.Description ?? '',
    url: v.PrimaryURL ?? '',
    references: (v.References ?? []).slice(0, 4),
    cwe: v.CweIDs ?? [],
    cvss: cvss.length ? Math.max(...cvss) : null,
    published: v.PublishedDate ? v.PublishedDate.slice(0, 10) : '',
    direct: dep.direct,
    chains: dep.chains,
    suppressed: Boolean(suppression),
    exception: suppression ? { id: ex?.id ?? '-', expires: ex?.expires ?? null, source: suppression.Source } : null,
  };
}
const open = [];
const accepted = [];
for (const r of report.Results ?? []) {
  for (const v of r.Vulnerabilities ?? []) open.push(normalise(v, null));
  for (const m of r.ExperimentalModifiedFindings ?? []) if (m.Type === 'vulnerability') accepted.push(normalise(m.Finding, m));
}
const bySeverity = (list) => Object.fromEntries(SEVERITIES.map((s) => [s, list.filter((f) => f.severity === s).sort((a, b) => a.pkg.localeCompare(b.pkg) || a.id.localeCompare(b.id))]));
const openBySev = bySeverity(open);
const acceptedBySev = bySeverity(accepted);
const blocking = openBySev.CRITICAL.length + openBySev.HIGH.length;

// ---------- fix guidance ---------------------------------------------------------
function howToFix(f) {
  if (!f.fixed.length) {
    return `<strong>No fixed version published yet.</strong> Watch the advisory. If it blocks a merge, request a time-boxed exception in <code>.trivyignore</code> (needs code-owner approval).`;
  }
  const target = f.sameMajorFix ?? f.nextMajorFix;
  const majorJump = !f.sameMajorFix;
  const warn = majorJump
    ? `<div class="warn">⚠ Every fixed version is a new <strong>major</strong> version (${esc(f.installed)} → ${esc(target)}). Expect breaking changes; plan and test the upgrade.</div>`
    : '';
  if (f.direct) {
    return `Upgrade the direct dependency: <code>npm install ${esc(f.pkg)}@${esc(target)}</code>, then commit <code>package.json</code> and <code>package-lock.json</code>.${warn}`;
  }
  const root = f.chains[0]?.[0];
  return `Transitive dependency${root ? ` (pulled in by <code>${esc(root)}</code>)` : ''}. Try <code>npm update ${esc(f.pkg)}</code> or <code>npm audit fix</code> (without <code>--force</code>) to move to <code>${esc(target)}</code>. If the parent pins an older range, upgrade ${root ? `<code>${esc(root)}</code>` : 'the parent package'} or add an <code>overrides</code> entry for <code>${esc(f.pkg)}</code> in <code>package.json</code>.${warn}`;
}
const daysLeft = (d) => (d ? Math.ceil((new Date(`${d}T00:00:00Z`) - today) / 86400000) : null);

// ---------- HTML ------------------------------------------------------------------
const meta = {
  repo: env.GITHUB_REPOSITORY ?? report.ArtifactName ?? 'repository',
  server: env.GITHUB_SERVER_URL ?? 'https://github.com',
  runId: env.GITHUB_RUN_ID,
  sha: (env.GITHUB_SHA ?? report.Metadata?.Commit ?? '').slice(0, 7),
  branch: env.REPORT_BRANCH ?? report.Metadata?.Branch ?? '',
  context: env.REPORT_CONTEXT ?? '',
  trivy: env.TRIVY_VERSION ?? report.Trivy?.Version ?? '',
  scanned: (report.CreatedAt ?? today.toISOString()).replace('T', ' ').slice(0, 16) + ' UTC',
};
const runUrl = meta.runId ? `${meta.server}/${meta.repo}/actions/runs/${meta.runId}` : null;
const SEV_LABEL = { CRITICAL: 'Critical', HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low', UNKNOWN: 'Unknown' };
const SEV_HELP = {
  CRITICAL: 'Fix immediately. Blocks the merge.',
  HIGH: 'Fix before merging. Blocks the merge.',
  MEDIUM: 'Plan a fix. Does not block the merge.',
  LOW: 'Fix when convenient. Does not block the merge.',
  UNKNOWN: 'Severity not rated by the advisory source. Review manually.',
};

function row(f) {
  const chain = f.chains.length
    ? f.chains.map((c) => `<div class="chain">${c.map(esc).join(' <span class="sep">›</span> ')}</div>`).join('')
    : '<div class="chain muted">not found in package-lock.json</div>';
  const status = f.suppressed
    ? (() => { const d = daysLeft(f.exception.expires); return `<span class="pill accepted">Accepted risk · ${esc(f.exception.id)}</span><div class="small">expires ${esc(f.exception.expires ?? 'never')}${d !== null ? ` (${d < 0 ? 'EXPIRED' : `${d} days left`})` : ''}</div>`; })()
    : f.severity === 'CRITICAL' || f.severity === 'HIGH'
      ? '<span class="pill block">Blocks merge</span>'
      : '<span class="pill info">Not blocking</span>';
  const search = [f.id, f.pkg, f.title, ...f.chains.flat()].join(' ').toLowerCase();
  return `
  <tbody class="finding" data-sev="${f.severity}" data-search="${esc(search)}">
    <tr>
      <td><span class="sev ${f.severity}">${SEV_LABEL[f.severity]}</span>${f.cvss ? `<div class="small">CVSS ${f.cvss}</div>` : ''}</td>
      <td><a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.id)}</a><div class="small">${esc(f.published)}</div></td>
      <td><strong>${esc(f.pkg)}</strong><div class="small">${f.direct ? 'direct dependency' : 'transitive'}</div></td>
      <td><code>${esc(f.installed)}</code></td>
      <td>${f.fixed.length ? f.fixed.map((v) => `<code class="${v === f.sameMajorFix ? 'best' : ''}">${esc(v)}</code>`).join(' ') : '<span class="muted">no fix yet</span>'}</td>
      <td>${esc(f.title)}</td>
      <td>${status}</td>
    </tr>
    <tr class="details"><td colspan="7"><details>
      <summary>How to fix &amp; details</summary>
      <div class="grid">
        <div><h4>How to fix</h4><p>${howToFix(f)}</p>
          <h4>Dependency path</h4>${chain}</div>
        <div><h4>Description</h4><p class="desc">${esc(f.description).slice(0, 1500)}</p>
          ${f.cwe.length ? `<p class="small">CWE: ${f.cwe.map(esc).join(', ')}</p>` : ''}
          ${f.references.length ? `<h4>References</h4><ul>${f.references.map((r) => `<li><a href="${esc(r)}" target="_blank" rel="noopener">${esc(r)}</a></li>`).join('')}</ul>` : ''}</div>
      </div>
    </details></td></tr>
  </tbody>`;
}
function table(list) {
  return `<table><thead><tr><th>Severity</th><th>Vulnerability</th><th>Package</th><th>Installed</th><th>Fixed in</th><th>Issue</th><th>Status</th></tr></thead>${list.map(row).join('')}</table>`;
}
function section(sev, list, prefix) {
  return `<section class="sev-section" data-sev="${sev}" id="${prefix}-${sev.toLowerCase()}">
    <h3><span class="sev ${sev}">${SEV_LABEL[sev]}</span> ${list.length} finding${list.length === 1 ? '' : 's'} <span class="muted small">· ${SEV_HELP[sev]}</span></h3>
    ${list.length ? table(list) : '<p class="muted">None.</p>'}
  </section>`;
}

const verdict = blocking
  ? `<div class="verdict fail">❌ Security Gate: <strong>BLOCKED</strong>: ${blocking} open Critical/High finding${blocking === 1 ? '' : 's'} must be fixed (or covered by an approved exception) before merging.</div>`
  : `<div class="verdict pass">✅ Security Gate: <strong>PASSED</strong>: no open Critical or High findings.</div>`;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trivy vulnerability report: ${esc(meta.repo)} ${esc(meta.context)}</title>
<style>
:root{--bg:#f6f8fa;--card:#fff;--text:#1f2328;--muted:#656d76;--border:#d0d7de;
 --critical:#8b0000;--high:#d1242f;--medium:#bf8700;--low:#0969da;--unknown:#6e7781;--accepted:#8250df;--ok:#1a7f37}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--text)}
header{background:#24292f;color:#fff;padding:20px 24px}header h1{margin:0 0 6px;font-size:22px}
header .meta{display:flex;flex-wrap:wrap;gap:6px 22px;font-size:13px;color:#d0d7de}header a{color:#9ecbff}
main{max-width:1400px;margin:0 auto;padding:20px 24px 60px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0}
.card{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:14px;border-top:5px solid var(--c);text-decoration:none;color:inherit}
.card .n{font-size:30px;font-weight:700;color:var(--c)}.card .l{font-weight:600}.card .s{font-size:12px;color:var(--muted)}
.verdict{padding:12px 16px;border-radius:8px;font-size:15px;margin:8px 0 16px}.verdict.fail{background:#ffebe9;border:1px solid #ff8182}.verdict.pass{background:#dafbe1;border:1px solid #4ac26b}
.guide{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin-bottom:16px}.guide ul{margin:6px 0 0 18px;padding:0}
.toolbar{position:sticky;top:0;z-index:5;background:var(--bg);padding:10px 0;display:flex;flex-wrap:wrap;gap:12px;align-items:center;border-bottom:1px solid var(--border)}
.toolbar input[type=search]{flex:1;min-width:220px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:14px}
.toolbar label{white-space:nowrap;cursor:pointer}
h2{margin:28px 0 8px;font-size:19px;border-bottom:1px solid var(--border);padding-bottom:6px}h3{margin:20px 0 8px;font-size:16px}h4{margin:8px 0 4px;font-size:13px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--border);border-radius:8px;overflow:hidden}
th{background:#eaeef2;text-align:left;padding:8px;font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:var(--muted)}
td{padding:8px;border-top:1px solid var(--border);vertical-align:top}tr.details td{border-top:0;padding-top:0}
tbody.finding:hover{background:#f6f8fa}
.sev{display:inline-block;padding:2px 8px;border-radius:12px;color:#fff;font-weight:600;font-size:12px}
.sev.CRITICAL{background:var(--critical)}.sev.HIGH{background:var(--high)}.sev.MEDIUM{background:var(--medium)}.sev.LOW{background:var(--low)}.sev.UNKNOWN{background:var(--unknown)}
.pill{display:inline-block;padding:2px 8px;border-radius:12px;font-size:12px;font-weight:600;border:1px solid}
.pill.block{color:var(--high);border-color:var(--high);background:#ffebe9}.pill.info{color:var(--muted);border-color:var(--border)}
.pill.accepted{color:var(--accepted);border-color:var(--accepted);background:#fbefff}
code{background:#eff1f3;padding:1px 5px;border-radius:4px;font-size:12px}code.best{background:#dafbe1;font-weight:600}
.small{font-size:12px;color:var(--muted)}.muted{color:var(--muted)}
details summary{cursor:pointer;color:#0969da;font-size:13px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px;padding:6px 4px}
.chain{font-family:ui-monospace,Consolas,monospace;font-size:12px;margin:2px 0}.chain .sep{color:var(--muted)}
.desc{white-space:pre-wrap;font-size:13px}.warn{margin-top:6px;padding:6px 8px;background:#fff8c5;border:1px solid #d4a72c;border-radius:6px}
footer{color:var(--muted);font-size:12px;margin-top:30px}
@media (max-width:900px){.grid{grid-template-columns:1fr}th:nth-child(6),td:nth-child(6){display:none}}
@media print{.toolbar{display:none}details{display:block}details>*{display:block}body{background:#fff}}
</style></head>
<body>
<header>
  <h1>Trivy vulnerability report</h1>
  <div class="meta">
    <span>Repository: <strong>${esc(meta.repo)}</strong></span>
    ${meta.context ? `<span>Context: <strong>${esc(meta.context)}</strong></span>` : ''}
    ${meta.branch ? `<span>Branch: <strong>${esc(meta.branch)}</strong></span>` : ''}
    ${meta.sha ? `<span>Commit: <strong>${esc(meta.sha)}</strong></span>` : ''}
    <span>Scanned: ${esc(meta.scanned)}</span>
    ${meta.trivy ? `<span>Trivy ${esc(meta.trivy)}</span>` : ''}
    <span>Source: package-lock.json (direct + transitive, dev included)</span>
    ${runUrl ? `<span><a href="${esc(runUrl)}">Workflow run</a></span>` : ''}
  </div>
</header>
<main>
  ${verdict}
  <div class="cards">
    ${SEVERITIES.filter((s) => s !== 'UNKNOWN' || openBySev.UNKNOWN.length).map((s) => `<a class="card" style="--c:var(--${s.toLowerCase()})" href="#open-${s.toLowerCase()}"><div class="n">${openBySev[s].length}</div><div class="l">${SEV_LABEL[s]}</div><div class="s">${SEV_HELP[s]}</div></a>`).join('')}
    <a class="card" style="--c:var(--accepted)" href="#accepted"><div class="n">${accepted.length}</div><div class="l">Accepted risk</div><div class="s">Suppressed by approved exceptions in .trivyignore</div></a>
  </div>
  <div class="guide"><strong>How to use this report</strong>
    <ul>
      <li><strong>Critical / High</strong> findings block the merge. Fix them first; open <em>How to fix &amp; details</em> under each finding.</li>
      <li><strong>Fixed in</strong>: the highlighted version is the fix within the same major version (lowest risk). If none is highlighted, the fix needs a major upgrade.</li>
      <li><strong>Transitive</strong> findings come from another package; the <em>dependency path</em> shows which top-level dependency pulls them in.</li>
      <li><strong>Accepted risk</strong> findings are approved, time-boxed exceptions. They block again automatically after their expiry date.</li>
    </ul>
  </div>
  <div class="toolbar">
    <input type="search" id="q" placeholder="Search CVE, package, title or dependency path…">
    ${SEVERITIES.map((s) => `<label><input type="checkbox" class="sevf" value="${s}" checked> ${SEV_LABEL[s]}</label>`).join('')}
    <label><input type="checkbox" id="showAccepted" checked> Accepted risk</label>
    <span class="small" id="count"></span>
  </div>

  <h2 id="open">Open findings (${open.length})</h2>
  ${SEVERITIES.filter((s) => s !== 'UNKNOWN' || openBySev.UNKNOWN.length).map((s) => section(s, openBySev[s], 'open')).join('')}

  <div id="acceptedWrap">
  <h2 id="accepted">Accepted risk: suppressed by approved exceptions (${accepted.length})</h2>
  <p class="muted">These findings do not block the merge until the exception expires. Each exception is recorded in <code>.trivyignore</code> and approved by the code owner.</p>
  ${accepted.length ? SEVERITIES.filter((s) => acceptedBySev[s].length).map((s) => section(s, acceptedBySev[s], 'accepted')).join('') : '<p class="muted">No suppressed findings.</p>'}
  </div>

  <footer>Generated by .github/scripts/trivy-html-report.mjs from the Trivy JSON report. Advisory data: Trivy vulnerability DB (GitHub Advisory Database, NVD and vendor advisories).</footer>
</main>
<script>
(function(){
  var q=document.getElementById('q'),boxes=[].slice.call(document.querySelectorAll('.sevf')),acc=document.getElementById('showAccepted'),count=document.getElementById('count');
  function apply(){
    var term=q.value.trim().toLowerCase(),sev={};boxes.forEach(function(b){sev[b.value]=b.checked});
    document.getElementById('acceptedWrap').style.display=acc.checked?'':'none';
    var shown=0;
    [].forEach.call(document.querySelectorAll('tbody.finding'),function(tb){
      var ok=sev[tb.dataset.sev]&&(!term||tb.dataset.search.indexOf(term)>-1);
      tb.style.display=ok?'':'none';
      if(ok&&(acc.checked||!tb.closest('#acceptedWrap')))shown++;
    });
    [].forEach.call(document.querySelectorAll('.sev-section'),function(s){s.style.display=sev[s.dataset.sev]?'':'none'});
    count.textContent=shown+' finding(s) shown';
  }
  q.addEventListener('input',apply);boxes.forEach(function(b){b.addEventListener('change',apply)});acc.addEventListener('change',apply);apply();
})();
</script>
</body></html>`;

fs.writeFileSync(args.out, html);
console.log(`HTML report written to ${args.out}: open ${open.length} (critical ${openBySev.CRITICAL.length}, high ${openBySev.HIGH.length}, medium ${openBySev.MEDIUM.length}, low ${openBySev.LOW.length}), accepted risk ${accepted.length}`);
