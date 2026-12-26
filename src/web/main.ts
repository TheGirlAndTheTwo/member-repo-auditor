import './style.css';
import { dateStamp, parseCsv, stripTransient, toCsv, type RepoRecord, type Row, type TriageStatus } from '../shared/schema';
import { autoTriage, isEmptyRepo, isUntouchedFork } from '../shared/heuristics';
import { mergeScans, type MergeSummary } from '../shared/merge';
import { Scanner, type TargetType } from '../shared/scanner';
import { applyFilters, defaultFilters, needsAttention, type Filters } from './filters';
import { clearDraft, loadDraft, saveDraft } from './store';
import { scanMessage } from './scan';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const safeUrl = (u: string) => (/^https:\/\//i.test(u) ? u : '#');
const PAGE = 300;

let rows: Row[] = [];
let filters: Filters = defaultFilters();
let selected = new Set<string>();
let summary: MergeSummary | null = null;
let excludeRemoved = true;
let limit = PAGE;
let scanning: AbortController | null = null;
let message = '';

const persist = () => { saveDraft(rows).catch(() => {}); };
const hasBase = () => rows.length > 0;

// ---------- Ingestion ----------
function ingest(scan: RepoRecord[], mode: 'base' | 'merge', incompleteMembers: ReadonlySet<string> = new Set(), preserveMissing = false) {
  if (mode === 'merge' && hasBase()) {
    const r = mergeScans(rows, scan, incompleteMembers, preserveMissing);
    rows = r.rows;
    summary = r.summary;
  } else {
    rows = scan.map((r) => ({ ...r }));
    summary = null;
  }
  selected.clear();
  limit = PAGE;
  persist();
  render();
}

async function handleFile(file: File, mode: 'base' | 'merge') {
  try {
    ingest(parseCsv(await file.text()), mode);
    message = '';
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
    renderIngest();
  }
}

function dropZone(id: string, label: string, mode: 'base' | 'merge') {
  return `<div data-drop="${mode}" class="border-2 border-dashed rounded-lg bg-white p-6 text-center text-sm text-slate-600 hover:border-indigo-400">
    <div class="font-medium mb-2">${label}</div>
    <div class="mb-3">Drag &amp; drop a CSV here, or</div>
    <input id="${id}" type="file" accept=".csv,text/csv" class="text-xs" />
  </div>`;
}

function renderIngest() {
  const merge = hasBase();
  $('ingest').innerHTML = `
    ${merge ? dropZone('merge-file', 'Import &amp; Merge New Scan (CSV)', 'merge') : dropZone('base-file', 'Load Base State (GHA scan or saved audit CSV)', 'base')}
    <form id="live-form" class="bg-white border rounded-lg p-4 text-sm space-y-2">
      <div class="font-medium">${merge ? 'Live Scan &amp; Merge' : 'Direct Live Scan'}
        <span title="Requires a Classic GitHub PAT with read:org (for Organization) or read:enterprise (for Enterprise) scope. Token is kept strictly in browser memory and sent only to https://api.github.com/graphql." class="ml-1 cursor-help text-indigo-600">ⓘ</span></div>
      <p class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">Requires a Classic GitHub PAT with <code>read:org</code> (Organization) or <code>read:enterprise</code> (Enterprise) scope. Token is kept strictly in browser memory and sent only to <code>https://api.github.com/graphql</code>.</p>
      <div class="flex gap-2">
        <select name="type" class="border rounded px-2 py-1"><option value="organization">Org</option><option value="enterprise">Enterprise</option></select>
        <input name="target" required placeholder="Org login / Enterprise slug" class="border rounded px-2 py-1 flex-1" />
      </div>
      <input name="pat" type="password" required autocomplete="off" placeholder="GitHub PAT" class="border rounded px-2 py-1 w-full" />
      <div class="flex gap-2 items-center">
        <button class="bg-indigo-600 text-white rounded px-3 py-1 disabled:opacity-50" ${scanning ? 'disabled' : ''}>Start scan</button>
        ${scanning ? '<button type="button" id="cancel-scan" class="border rounded px-3 py-1">Cancel</button>' : ''}
      </div>
      <div id="progress" class="text-xs text-slate-600"></div>
    </form>
    ${message ? `<div class="md:col-span-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2">${esc(message)}</div>` : ''}`;

  document.querySelectorAll<HTMLElement>('[data-drop]').forEach((z) => {
    const mode = z.dataset.drop as 'base' | 'merge';
    z.addEventListener('dragover', (e) => { e.preventDefault(); z.classList.add('border-indigo-500'); });
    z.addEventListener('dragleave', () => z.classList.remove('border-indigo-500'));
    z.addEventListener('drop', (e) => { e.preventDefault(); const f = (e as DragEvent).dataTransfer?.files[0]; if (f) handleFile(f, mode); });
    z.querySelector('input')!.addEventListener('change', (e) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) handleFile(f, mode); });
  });
  $('live-form').addEventListener('submit', (e) => { e.preventDefault(); startLiveScan(e.target as HTMLFormElement); });
  document.getElementById('cancel-scan')?.addEventListener('click', () => scanning?.abort());
}

async function startLiveScan(form: HTMLFormElement) {
  const fd = new FormData(form);
  const mode = hasBase() ? 'merge' : 'base';
  scanning = new AbortController();
  message = '';
  const bar = (html: string) => { const p = document.getElementById('progress'); if (p) p.innerHTML = html; };
  // Token lives only in this closure for the duration of the scan.
  const scanner = new Scanner({
    targetType: fd.get('type') as TargetType,
    target: String(fd.get('target')).trim(),
    token: String(fd.get('pat')).trim(),
    signal: scanning.signal,
    onLog: (m) => bar(esc(m)),
    onProgress: (p) => {
      const pct = p.totalMembers ? Math.round((p.scannedMembers / p.totalMembers) * 100) : 0;
      bar(`<div class="h-2 bg-slate-200 rounded overflow-hidden"><div class="h-2 bg-indigo-600" style="width:${pct}%"></div></div>
        ${p.scannedMembers}/${p.totalMembers} members · ${p.reposFound} repos · rate limit remaining: ${p.rateLimitRemaining ?? 'n/a'}`);
    },
  });
  (form.elements.namedItem('pat') as HTMLInputElement).value = '';
  try {
    const res = await scanner.scan();
    scanning = null;
    message = scanMessage(res);
    ingest(res.records, mode, new Set(res.failedLookups.map((f) => f.login)), res.memberErrors.length > 0);
  } catch (e) {
    scanning = null;
    message = (e as Error).name === 'AbortError' ? 'Scan cancelled.' : e instanceof Error ? e.message : String(e);
    renderIngest();
  }
}

// ---------- Rendering ----------
function render() {
  renderIngest();
  $('workspace').classList.toggle('hidden', !hasBase());
  $('header-actions').innerHTML = hasBase() ? `
    <label class="flex items-center gap-1"><input type="checkbox" id="excl" ${excludeRemoved ? 'checked' : ''}/> Exclude REMOVED on export</label>
    <button id="export" class="bg-emerald-600 text-white rounded px-3 py-1">Export Audit State (.csv)</button>
    <button id="reset" class="border rounded px-3 py-1">Reset Workspace</button>` : '';
  if (hasBase()) {
    $('excl').addEventListener('change', (e) => { excludeRemoved = (e.target as HTMLInputElement).checked; });
    $('export').addEventListener('click', exportCsv);
    $('reset').addEventListener('click', async () => {
      if (!confirm('Discard the current workspace and saved draft?')) return;
      rows = []; summary = null; selected.clear(); filters = defaultFilters();
      await clearDraft().catch(() => {});
      render();
    });
    renderBanner(); renderKpis(); renderNoise(); renderFilters(); renderTable();
  }
}

const chip = (label: string, attrs: string, cls: string) => `<button ${attrs} class="rounded-full px-3 py-1 text-xs font-medium ${cls}">${label}</button>`;

function renderBanner() {
  if (!summary) { $('banner').innerHTML = ''; return; }
  $('banner').innerHTML = `<div class="bg-white border rounded p-3 flex flex-wrap gap-2 items-center text-sm">
    <span class="font-medium">Merge report:</span>
    ${chip(`+${summary.added} New`, 'data-diff="NEW"', 'bg-blue-100 text-blue-800')}
    ${chip(`~${summary.updatedSinceReview} Updated Since Review`, 'data-diff="UPDATED_SINCE_REVIEW"', 'bg-amber-100 text-amber-800')}
    ${chip(`-${summary.removed} Removed/Privatized`, 'data-diff="REMOVED"', 'bg-slate-200 text-slate-700')}</div>`;
  $('banner').querySelectorAll<HTMLElement>('[data-diff]').forEach((b) => b.addEventListener('click', () => {
    filters = { ...defaultFilters(), diff: b.dataset.diff as Filters['diff'] };
    limit = PAGE; renderFilters(); renderTable();
  }));
}

function renderKpis() {
  const cards: Array<[string, number, string, Partial<Filters>]> = [
    ['Total Repos', rows.length, 'text-slate-900', {}],
    ['Needs Attention', rows.filter(needsAttention).length, 'text-amber-600', { attention: true }],
    ['Potential Leaks', rows.filter((r) => r.triage_status === 'POTENTIAL_LEAK').length, 'text-red-600', { triage: 'POTENTIAL_LEAK' }],
    ['Verified Safe', rows.filter((r) => r.triage_status === 'SAFE' && r.verified).length, 'text-green-600', { triage: 'SAFE', verified: 'VERIFIED' }],
  ];
  $('kpis').innerHTML = cards.map(([l, n, c], i) => `<button data-kpi="${i}" class="bg-white border rounded p-3 text-left hover:border-indigo-400">
    <div class="text-xs text-slate-500">${l}</div><div class="text-2xl font-semibold ${c}">${n}</div></button>`).join('');
  $('kpis').querySelectorAll<HTMLElement>('[data-kpi]').forEach((b) => b.addEventListener('click', () => {
    filters = { ...defaultFilters(), ...cards[Number(b.dataset.kpi)][3] };
    limit = PAGE; renderFilters(); renderTable();
  }));
}

function renderNoise() {
  const forks = rows.filter((r) => r.triage_status === 'UNREVIEWED' && isUntouchedFork(r)).length;
  const empty = rows.filter((r) => r.triage_status === 'UNREVIEWED' && isEmptyRepo(r)).length;
  $('noise').innerHTML = `<span class="font-medium">Noise reduction:</span>
    <button data-auto="untouched-fork" class="border rounded px-3 py-1 hover:bg-slate-100">Auto-mark Untouched Forks as SAFE (${forks})</button>
    <button data-auto="empty-repo" class="border rounded px-3 py-1 hover:bg-slate-100">Auto-mark Empty Repos (0 KB) as SAFE (${empty})</button>`;
  $('noise').querySelectorAll<HTMLElement>('[data-auto]').forEach((b) => b.addEventListener('click', () => {
    const r = autoTriage(rows, b.dataset.auto as 'untouched-fork' | 'empty-repo');
    rows = r.rows; persist(); render();
  }));
}

function sel(name: string, opts: string[], val: string) {
  return `<select data-f="${name}" class="border rounded px-2 py-1">${opts.map((o) => `<option ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
}

function renderFilters() {
  $('filters').innerHTML = `<input data-f="q" value="${esc(filters.q)}" placeholder="Search user, repo, description, notes" class="border rounded px-2 py-1 w-72" />
    status ${sel('triage', ['ALL', 'UNREVIEWED', 'SAFE', 'POTENTIAL_LEAK'], filters.triage)}
    verified ${sel('verified', ['ALL', 'VERIFIED', 'UNVERIFIED'], filters.verified)}
    diff ${sel('diff', ['ALL', 'NEW', 'UPDATED_SINCE_REVIEW', 'REMOVED'], filters.diff)}
    type ${sel('fork', ['ALL', 'ORIGINAL_ONLY', 'MODIFIED_FORKS_ONLY', 'UNTOUCHED_FORKS'], filters.fork)}
    ${filters.attention ? '<span class="text-xs bg-amber-100 text-amber-800 rounded px-2 py-1">Needs attention only <button data-clear-att>✕</button></span>' : ''}
    <button id="clear-f" class="text-indigo-600 text-xs">Clear filters</button>`;
  $('filters').querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-f]').forEach((el) => {
    el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => {
      (filters as unknown as Record<string, string>)[el.dataset.f!] = el.value;
      limit = PAGE; renderTable();
    });
  });
  document.querySelector('[data-clear-att]')?.addEventListener('click', () => { filters.attention = false; renderFilters(); renderTable(); });
  $('clear-f').addEventListener('click', () => { filters = defaultFilters(); limit = PAGE; renderFilters(); renderTable(); });
}

const badge = (t: string, c: string) => `<span class="inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${c}">${t}</span>`;
const pill = (r: Row, s: TriageStatus, on: string) =>
  `<button data-set="${s}" data-id="${r.repo_id}" class="px-2 py-1 text-[11px] border first:rounded-l last:rounded-r ${r.triage_status === s ? on + ' text-white' : 'bg-white text-slate-600'}">${s}</button>`;

function renderTable() {
  const list = applyFilters(rows, filters);
  const shown = list.slice(0, limit);
  const allSel = shown.length > 0 && shown.every((r) => selected.has(r.repo_id));
  $('table').innerHTML = `<thead class="bg-slate-100 text-left text-xs uppercase text-slate-500"><tr>
    <th class="p-2"><input type="checkbox" id="sel-all" ${allSel ? 'checked' : ''}/></th><th class="p-2">Repository</th><th class="p-2">Pushed</th><th class="p-2">Status</th><th class="p-2">Verified</th><th class="p-2">Notes</th></tr></thead>
    <tbody>${shown.map((r) => {
      const removed = r.diff_status === 'REMOVED';
      const badges = [
        r.diff_status === 'NEW' ? badge('NEW', 'bg-blue-100 text-blue-800') : '',
        r.diff_status === 'UPDATED_SINCE_REVIEW' ? badge('UPDATED SINCE REVIEW', 'bg-amber-100 text-amber-800') : '',
        removed ? badge('REMOVED', 'bg-slate-200 text-slate-600') : '',
        isUntouchedFork(r) ? badge('UNTOUCHED FORK', 'bg-purple-100 text-purple-800') : r.is_fork ? badge('FORK', 'bg-slate-100 text-slate-600') : '',
        isEmptyRepo(r) ? badge('0 KB', 'bg-slate-100 text-slate-600') : '',
      ].join(' ');
      return `<tr class="border-t align-top ${removed ? 'opacity-50' : ''} ${r.diff_status === 'UPDATED_SINCE_REVIEW' ? 'bg-amber-50' : ''}">
        <td class="p-2"><input type="checkbox" data-sel="${r.repo_id}" ${selected.has(r.repo_id) ? 'checked' : ''}/></td>
        <td class="p-2 max-w-md"><a class="text-indigo-700 hover:underline ${removed ? 'line-through' : ''}" target="_blank" rel="noopener noreferrer" href="${esc(safeUrl(r.repo_url))}">${esc(r.user_login)}/${esc(r.repo_name)}</a>
          <a class="text-xs text-slate-500 hover:underline ml-1" target="_blank" rel="noopener noreferrer" href="https://github.com/${encodeURIComponent(r.user_login)}">@${esc(r.user_login)}</a>
          <div class="mt-0.5 space-x-1">${badges}</div>
          <div class="text-xs text-slate-500 truncate">${esc(r.description)}</div></td>
        <td class="p-2 whitespace-nowrap text-xs">${esc(r.pushed_at.slice(0, 10))}<div class="text-slate-400">${r.disk_usage_kb} KB ${esc(r.primary_language)}</div></td>
        <td class="p-2 whitespace-nowrap"><div class="inline-flex">${pill(r, 'UNREVIEWED', 'bg-slate-500')}${pill(r, 'SAFE', 'bg-green-600')}${pill(r, 'POTENTIAL_LEAK', 'bg-red-600')}</div></td>
        <td class="p-2"><input type="checkbox" data-ver="${r.repo_id}" ${r.verified ? 'checked' : ''}/></td>
        <td class="p-2"><input data-notes="${r.repo_id}" value="${esc(r.notes)}" class="border rounded px-2 py-1 w-full min-w-48" /></td></tr>`;
    }).join('') || '<tr><td colspan="6" class="p-6 text-center text-slate-400">No matching repositories</td></tr>'}</tbody>`;
  $('more').innerHTML = list.length > shown.length ? `<button id="more-btn" class="border rounded px-3 py-1 text-sm">Show more (${list.length - shown.length} remaining)</button>` : `<span class="text-xs text-slate-400">${list.length} shown</span>`;
  document.getElementById('more-btn')?.addEventListener('click', () => { limit += PAGE; renderTable(); });
  renderBulk();

  const byId = (id: string) => rows.find((r) => r.repo_id === id)!;
  const update = (id: string, patch: Partial<Row>) => { Object.assign(byId(id), patch); persist(); renderKpis(); renderNoise(); };
  const t = $('table');
  t.querySelector('#sel-all')?.addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    shown.forEach((r) => (on ? selected.add(r.repo_id) : selected.delete(r.repo_id)));
    renderTable();
  });
  t.querySelectorAll<HTMLInputElement>('[data-sel]').forEach((c) => c.addEventListener('change', () => {
    c.checked ? selected.add(c.dataset.sel!) : selected.delete(c.dataset.sel!); renderBulk();
  }));
  t.querySelectorAll<HTMLElement>('[data-set]').forEach((b) => b.addEventListener('click', () => { update(b.dataset.id!, { triage_status: b.dataset.set as TriageStatus }); renderTable(); }));
  t.querySelectorAll<HTMLInputElement>('[data-ver]').forEach((c) => c.addEventListener('change', () => {
    const r = byId(c.dataset.ver!);
    update(r.repo_id, c.checked ? { verified: true, last_reviewed_push: r.pushed_at } : { verified: false });
  }));
  t.querySelectorAll<HTMLInputElement>('[data-notes]').forEach((i) => i.addEventListener('change', () => update(i.dataset.notes!, { notes: i.value })));
}

function renderBulk() {
  const el = $('bulk');
  el.classList.toggle('hidden', selected.size === 0);
  if (!selected.size) return;
  el.innerHTML = `<span class="font-medium">${selected.size} selected</span>
    <button data-bs="SAFE" class="border bg-white rounded px-2 py-1">Mark SAFE</button>
    <button data-bs="POTENTIAL_LEAK" class="border bg-white rounded px-2 py-1">Mark POTENTIAL_LEAK</button>
    <button data-bs="UNREVIEWED" class="border bg-white rounded px-2 py-1">Mark UNREVIEWED</button>
    <button data-bv="true" class="border bg-white rounded px-2 py-1">Verify</button>
    <button data-bv="false" class="border bg-white rounded px-2 py-1">Unverify</button>
    <button id="purge" class="border bg-white rounded px-2 py-1 text-red-700">Purge REMOVED${rows.some((r) => r.diff_status === 'REMOVED') ? '' : ' (none)'}</button>
    <button id="desel" class="text-xs text-indigo-700">Clear selection</button>`;
  const apply = (fn: (r: Row) => Partial<Row>) => {
    rows = rows.map((r) => (selected.has(r.repo_id) ? { ...r, ...fn(r) } : r));
    persist(); render();
  };
  el.querySelectorAll<HTMLElement>('[data-bs]').forEach((b) => b.addEventListener('click', () => apply(() => ({ triage_status: b.dataset.bs as TriageStatus }))));
  el.querySelectorAll<HTMLElement>('[data-bv]').forEach((b) => b.addEventListener('click', () =>
    apply((r) => (b.dataset.bv === 'true' ? { verified: true, last_reviewed_push: r.pushed_at } : { verified: false }))));
  $('purge').addEventListener('click', () => {
    rows = rows.filter((r) => !(r.diff_status === 'REMOVED' && selected.has(r.repo_id)));
    selected.clear(); persist(); render();
  });
  $('desel').addEventListener('click', () => { selected.clear(); renderTable(); });
}

function exportCsv() {
  const out: RepoRecord[] = rows.filter((r) => !(excludeRemoved && r.diff_status === 'REMOVED')).map(stripTransient);
  const url = URL.createObjectURL(new Blob([toCsv(out)], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `repo-audit-state-${dateStamp()}.csv` });
  a.click();
  URL.revokeObjectURL(url);
}

// ---------- Boot ----------
loadDraft().then((d) => { if (d?.length) rows = d; }).catch(() => {}).finally(render);
