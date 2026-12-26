import './style.css';
import { dateStamp, parseCsv, stripTransient, toCsv, type RepoRecord, type Row, type TriageStatus } from '../shared/schema';
import { autoTriage, isEmptyRepo, isUntouchedFork } from '../shared/heuristics';
import { mergeScans, type MergeSummary } from '../shared/merge';
import { Scanner, type TargetType } from '../shared/scanner';
import { applyFilters, defaultFilters, groupByMember, needsAttention, type Filters } from './filters';
import { clearDraft, loadDraft, saveDraft } from './store';
import { scanMessage } from './scan';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const safeUrl = (u: string) => (/^https:\/\//i.test(u) ? u : '#');
const PAGE = 300;
const GROUP_PAGE = 50;

const CARD = 'bg-white border rounded dark:bg-slate-900';
const BTN = 'border rounded bg-white hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800';
const INPUT = 'border rounded px-2 py-1 bg-white dark:bg-slate-800';
const LINK = 'text-indigo-700 hover:underline dark:text-indigo-300';
const TONE = {
  blue: 'bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200',
  amber: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  red: 'bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200',
  purple: 'bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200',
  slate: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200',
  muted: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
};

const storage = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

let rows: Row[] = [];
let filters: Filters = defaultFilters();
let selected = new Set<string>();
let summary: MergeSummary | null = null;
let excludeRemoved = true;
let limit = PAGE;
let groupLimit = GROUP_PAGE;
let groupView = storage.get('groupByMember') !== 'false';
const collapsed = new Set<string>();
let scanning: AbortController | null = null;
let message = '';

const persist = () => { saveDraft(rows).catch(() => {}); };
const hasBase = () => rows.length > 0;
const resetPaging = () => { limit = PAGE; groupLimit = GROUP_PAGE; };

// ---------- Theme ----------
type ThemePref = 'light' | 'dark' | 'system';
const THEMES: Record<ThemePref, { label: string; next: ThemePref }> = {
  light: { label: '☀️ Light', next: 'dark' },
  dark: { label: '🌙 Dark', next: 'system' },
  system: { label: '🖥️ System', next: 'light' },
};
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let theme: ThemePref = (() => { const t = storage.get('theme'); return t === 'light' || t === 'dark' ? t : 'system'; })();

function applyTheme() {
  document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && darkQuery.matches));
  const b = $('theme-toggle');
  b.textContent = THEMES[theme].label;
  b.title = `Theme: ${theme} (click to switch to ${THEMES[theme].next})`;
}

function initTheme() {
  applyTheme();
  darkQuery.addEventListener('change', () => { if (theme === 'system') applyTheme(); });
  $('theme-toggle').addEventListener('click', () => {
    theme = THEMES[theme].next;
    storage.set('theme', theme === 'system' ? null : theme);
    applyTheme();
  });
}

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
  resetPaging();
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
  return `<div data-drop="${mode}" class="border-2 border-dashed rounded-lg bg-white p-6 text-center text-sm text-slate-600 hover:border-indigo-400 dark:bg-slate-900 dark:text-slate-300">
    <div class="font-medium mb-2">${label}</div>
    <div class="mb-3">Drag &amp; drop a CSV here, or</div>
    <input id="${id}" type="file" accept=".csv,text/csv" class="text-xs" />
  </div>`;
}

function renderIngest() {
  const merge = hasBase();
  $('ingest').innerHTML = `
    ${merge ? dropZone('merge-file', 'Import &amp; Merge New Scan (CSV)', 'merge') : dropZone('base-file', 'Load Base State (GHA scan or saved audit CSV)', 'base')}
    <form id="live-form" class="${CARD} rounded-lg p-4 text-sm space-y-2">
      <div class="font-medium">${merge ? 'Live Scan &amp; Merge' : 'Direct Live Scan'}
        <span title="Requires a Classic GitHub PAT with read:org (for Organization) or read:enterprise (for Enterprise) scope. Token is kept strictly in browser memory and sent only to https://api.github.com/graphql." class="ml-1 cursor-help text-indigo-600 dark:text-indigo-300">ⓘ</span></div>
      <p class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2 dark:text-amber-200 dark:bg-amber-950/40 dark:border-amber-800">Requires a Classic GitHub PAT with <code>read:org</code> (Organization) or <code>read:enterprise</code> (Enterprise) scope. Token is kept strictly in browser memory and sent only to <code>https://api.github.com/graphql</code>.</p>
      <div class="flex gap-2">
        <select name="type" class="${INPUT}"><option value="organization">Org</option><option value="enterprise">Enterprise</option></select>
        <input name="target" required placeholder="Org login / Enterprise slug" class="${INPUT} flex-1" />
      </div>
      <input name="pat" type="password" required autocomplete="off" placeholder="GitHub PAT" class="${INPUT} w-full" />
      <div class="flex gap-2 items-center">
        <button class="bg-indigo-600 text-white rounded px-3 py-1 hover:bg-indigo-500 disabled:opacity-50" ${scanning ? 'disabled' : ''}>Start scan</button>
        ${scanning ? `<button type="button" id="cancel-scan" class="${BTN} px-3 py-1">Cancel</button>` : ''}
      </div>
      <div id="progress" class="text-xs text-slate-600 dark:text-slate-400"></div>
    </form>
    ${message ? `<div class="md:col-span-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2 dark:text-red-200 dark:bg-red-950/40 dark:border-red-800">${esc(message)}</div>` : ''}`;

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
      bar(`<div class="h-2 bg-slate-200 rounded overflow-hidden dark:bg-slate-700"><div class="h-2 bg-indigo-600" style="width:${pct}%"></div></div>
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
    <button id="export" class="bg-emerald-600 text-white rounded px-3 py-1 hover:bg-emerald-500">Export Audit State (.csv)</button>
    <button id="reset" class="${BTN} px-3 py-1">Reset Workspace</button>` : '';
  if (hasBase()) {
    $('excl').addEventListener('change', (e) => { excludeRemoved = (e.target as HTMLInputElement).checked; });
    $('export').addEventListener('click', exportCsv);
    $('reset').addEventListener('click', async () => {
      if (!confirm('Discard the current workspace and saved draft?')) return;
      rows = []; summary = null; selected.clear(); collapsed.clear(); filters = defaultFilters();
      await clearDraft().catch(() => {});
      render();
    });
    renderBanner(); renderKpis(); renderNoise(); renderFilters(); renderTable();
  }
}

const chip = (label: string, attrs: string, cls: string) => `<button ${attrs} class="rounded-full px-3 py-1 text-xs font-medium ${cls}">${label}</button>`;

function renderBanner() {
  if (!summary) { $('banner').innerHTML = ''; return; }
  $('banner').innerHTML = `<div class="${CARD} p-3 flex flex-wrap gap-2 items-center text-sm">
    <span class="font-medium">Merge report:</span>
    ${chip(`+${summary.added} New`, 'data-diff="NEW"', TONE.blue)}
    ${chip(`~${summary.updatedSinceReview} Updated Since Review`, 'data-diff="UPDATED_SINCE_REVIEW"', TONE.amber)}
    ${chip(`-${summary.removed} Removed/Privatized`, 'data-diff="REMOVED"', TONE.slate)}</div>`;
  $('banner').querySelectorAll<HTMLElement>('[data-diff]').forEach((b) => b.addEventListener('click', () => {
    filters = { ...defaultFilters(), diff: b.dataset.diff as Filters['diff'] };
    resetPaging(); renderFilters(); renderTable();
  }));
}

function renderKpis() {
  const cards: Array<[string, number, string, Partial<Filters>]> = [
    ['Total Repos', rows.length, 'text-slate-900 dark:text-slate-100', {}],
    ['Needs Attention', rows.filter(needsAttention).length, 'text-amber-600 dark:text-amber-400', { attention: true }],
    ['Potential Leaks', rows.filter((r) => r.triage_status === 'POTENTIAL_LEAK').length, 'text-red-600 dark:text-red-400', { triage: 'POTENTIAL_LEAK' }],
    ['Verified Safe', rows.filter((r) => r.triage_status === 'SAFE' && r.verified).length, 'text-green-600 dark:text-green-400', { triage: 'SAFE', verified: 'VERIFIED' }],
  ];
  $('kpis').innerHTML = cards.map(([l, n, c], i) => `<button data-kpi="${i}" class="${CARD} p-3 text-left hover:border-indigo-400">
    <div class="text-xs text-slate-500 dark:text-slate-400">${l}</div><div class="text-2xl font-semibold ${c}">${n}</div></button>`).join('');
  $('kpis').querySelectorAll<HTMLElement>('[data-kpi]').forEach((b) => b.addEventListener('click', () => {
    filters = { ...defaultFilters(), ...cards[Number(b.dataset.kpi)][3] };
    resetPaging(); renderFilters(); renderTable();
  }));
}

function renderNoise() {
  const forks = rows.filter((r) => r.triage_status === 'UNREVIEWED' && isUntouchedFork(r)).length;
  const empty = rows.filter((r) => r.triage_status === 'UNREVIEWED' && isEmptyRepo(r)).length;
  $('noise').innerHTML = `<span class="font-medium">Noise reduction:</span>
    <button data-auto="untouched-fork" class="${BTN} px-3 py-1">Auto-mark Untouched Forks as SAFE (${forks})</button>
    <button data-auto="empty-repo" class="${BTN} px-3 py-1">Auto-mark Empty Repos (0 KB) as SAFE (${empty})</button>`;
  $('noise').querySelectorAll<HTMLElement>('[data-auto]').forEach((b) => b.addEventListener('click', () => {
    const r = autoTriage(rows, b.dataset.auto as 'untouched-fork' | 'empty-repo');
    rows = r.rows; persist(); render();
  }));
}

function sel(name: string, opts: string[], val: string) {
  return `<select data-f="${name}" class="${INPUT}">${opts.map((o) => `<option ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
}

function renderFilters() {
  $('filters').innerHTML = `<input data-f="q" value="${esc(filters.q)}" placeholder="Search user, repo, description, notes" class="${INPUT} w-72" />
    status ${sel('triage', ['ALL', 'UNREVIEWED', 'SAFE', 'POTENTIAL_LEAK'], filters.triage)}
    verified ${sel('verified', ['ALL', 'VERIFIED', 'UNVERIFIED'], filters.verified)}
    diff ${sel('diff', ['ALL', 'NEW', 'UPDATED_SINCE_REVIEW', 'REMOVED'], filters.diff)}
    type ${sel('fork', ['ALL', 'ORIGINAL_ONLY', 'MODIFIED_FORKS_ONLY', 'UNTOUCHED_FORKS'], filters.fork)}
    ${filters.attention ? `<span class="text-xs rounded px-2 py-1 ${TONE.amber}">Needs attention only <button data-clear-att>✕</button></span>` : ''}
    <button id="clear-f" class="text-indigo-600 text-xs dark:text-indigo-300">Clear filters</button>
    <span class="ml-auto flex items-center gap-2">
      <label class="flex items-center gap-1"><input type="checkbox" id="group-view" ${groupView ? 'checked' : ''}/> Group by member</label>
      ${groupView ? `<button data-expand="all" class="${BTN} px-2 py-1 text-xs">Expand all</button><button data-expand="none" class="${BTN} px-2 py-1 text-xs">Collapse all</button>` : ''}
    </span>`;
  $('filters').querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-f]').forEach((el) => {
    el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => {
      (filters as unknown as Record<string, string>)[el.dataset.f!] = el.value;
      resetPaging(); renderTable();
    });
  });
  document.querySelector('[data-clear-att]')?.addEventListener('click', () => { filters.attention = false; renderFilters(); renderTable(); });
  $('clear-f').addEventListener('click', () => { filters = defaultFilters(); resetPaging(); renderFilters(); renderTable(); });
  $('group-view').addEventListener('change', (e) => {
    groupView = (e.target as HTMLInputElement).checked;
    storage.set('groupByMember', String(groupView));
    resetPaging(); renderFilters(); renderTable();
  });
  $('filters').querySelectorAll<HTMLElement>('[data-expand]').forEach((b) => b.addEventListener('click', () => {
    collapsed.clear();
    if (b.dataset.expand === 'none') applyFilters(rows, filters).forEach((r) => collapsed.add(r.user_login));
    renderTable();
  }));
}

const badge = (t: string, c: string) => `<span class="inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${c}">${t}</span>`;
const pill = (r: Row, s: TriageStatus, on: string) =>
  `<button data-set="${s}" data-id="${r.repo_id}" class="px-2 py-1 text-[11px] border first:rounded-l last:rounded-r ${r.triage_status === s ? on + ' text-white' : 'bg-white text-slate-600 dark:bg-slate-800 dark:text-slate-300'}">${s}</button>`;

function repoRow(r: Row, showOwner: boolean) {
  const removed = r.diff_status === 'REMOVED';
  const badges = [
    r.diff_status === 'NEW' ? badge('NEW', TONE.blue) : '',
    r.diff_status === 'UPDATED_SINCE_REVIEW' ? badge('UPDATED SINCE REVIEW', TONE.amber) : '',
    removed ? badge('REMOVED', TONE.slate) : '',
    isUntouchedFork(r) ? badge('UNTOUCHED FORK', TONE.purple) : r.is_fork ? badge('FORK', TONE.muted) : '',
    isEmptyRepo(r) ? badge('0 KB', TONE.muted) : '',
  ].join(' ');
  return `<tr class="border-t align-top ${removed ? 'opacity-50' : ''} ${r.diff_status === 'UPDATED_SINCE_REVIEW' ? 'bg-amber-50 dark:bg-amber-950/30' : ''}">
    <td class="p-2 ${showOwner ? '' : 'pl-8'}"><input type="checkbox" data-sel="${r.repo_id}" ${selected.has(r.repo_id) ? 'checked' : ''}/></td>
    <td class="p-2 max-w-md"><a class="${LINK} ${removed ? 'line-through' : ''}" target="_blank" rel="noopener noreferrer" href="${esc(safeUrl(r.repo_url))}">${showOwner ? `${esc(r.user_login)}/` : ''}${esc(r.repo_name)}</a>
      ${showOwner ? `<a class="text-xs text-slate-500 hover:underline ml-1 dark:text-slate-400" target="_blank" rel="noopener noreferrer" href="https://github.com/${encodeURIComponent(r.user_login)}">@${esc(r.user_login)}</a>` : ''}
      <div class="mt-0.5 space-x-1">${badges}</div>
      <div class="text-xs text-slate-500 truncate dark:text-slate-400">${esc(r.description)}</div></td>
    <td class="p-2 whitespace-nowrap text-xs">${esc(r.pushed_at.slice(0, 10))}<div class="text-slate-400 dark:text-slate-500">${r.disk_usage_kb} KB ${esc(r.primary_language)}</div></td>
    <td class="p-2 whitespace-nowrap"><div class="inline-flex">${pill(r, 'UNREVIEWED', 'bg-slate-500')}${pill(r, 'SAFE', 'bg-green-600')}${pill(r, 'POTENTIAL_LEAK', 'bg-red-600')}</div></td>
    <td class="p-2"><input type="checkbox" data-ver="${r.repo_id}" ${r.verified ? 'checked' : ''}/></td>
    <td class="p-2"><input data-notes="${r.repo_id}" value="${esc(r.notes)}" class="${INPUT} w-full min-w-48" /></td></tr>`;
}

function memberHeader(login: string, members: Row[], leaks: number, attention: number) {
  const open = !collapsed.has(login);
  const count = (pred: (r: Row) => boolean) => members.filter(pred).length;
  const added = count((r) => r.diff_status === 'NEW');
  const updated = count((r) => r.diff_status === 'UPDATED_SINCE_REVIEW');
  const allClear = !leaks && !attention && members.every((r) => r.triage_status === 'SAFE' && r.verified);
  const badges = [
    leaks ? badge(`${leaks} POTENTIAL LEAK${leaks > 1 ? 'S' : ''}`, TONE.red) : '',
    attention ? badge(`${attention} NEEDS ATTENTION`, TONE.amber) : '',
    added ? badge(`${added} NEW`, TONE.blue) : '',
    updated ? badge(`${updated} UPDATED`, TONE.amber) : '',
    allClear ? badge('ALL VERIFIED SAFE', 'bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200') : '',
  ].join(' ');
  return `<tr data-toggle="${esc(login)}" aria-expanded="${open}" class="border-t cursor-pointer select-none bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/70 dark:hover:bg-slate-800">
    <td class="p-2 w-8"><input type="checkbox" data-msel="${esc(login)}" title="Select all of @${esc(login)}'s repos" /></td>
    <td colspan="5" class="p-2"><span class="inline-flex items-center gap-2 flex-wrap">
      <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" class="w-4 h-4 text-slate-500 transition-transform ${open ? 'rotate-90' : ''}"><path d="M7.2 4.2a1 1 0 0 1 1.4 0l5 5a1 1 0 0 1 0 1.4l-5 5a1 1 0 1 1-1.4-1.4L11.5 10 7.2 5.6a1 1 0 0 1 0-1.4Z"/></svg>
      <a class="font-semibold ${LINK}" target="_blank" rel="noopener noreferrer" href="https://github.com/${encodeURIComponent(login)}">@${esc(login)}</a>
      <span class="text-xs text-slate-500 dark:text-slate-400">${members.length} repo${members.length === 1 ? '' : 's'}</span>
      ${badges}</span></td></tr>`;
}

function renderTable() {
  const list = applyFilters(rows, filters);
  let shown: Row[];
  let body: string;
  let more: string;
  let groupRows = new Map<string, Row[]>();
  if (groupView) {
    const groups = groupByMember(list);
    const visible = groups.slice(0, groupLimit);
    groupRows = new Map(visible.map((g) => [g.login, g.rows]));
    shown = visible.filter((g) => !collapsed.has(g.login)).flatMap((g) => g.rows);
    body = visible.map((g) => `<tbody>${memberHeader(g.login, g.rows, g.leaks, g.attention)}${collapsed.has(g.login) ? '' : g.rows.map((r) => repoRow(r, false)).join('')}</tbody>`).join('');
    more = groups.length > visible.length
      ? `<button id="more-btn" class="${BTN} px-3 py-1 text-sm">Show more members (${groups.length - visible.length} remaining)</button>`
      : `<span class="text-xs text-slate-400">${groups.length} member${groups.length === 1 ? '' : 's'} · ${list.length} repos</span>`;
  } else {
    shown = list.slice(0, limit);
    body = `<tbody>${shown.map((r) => repoRow(r, true)).join('')}</tbody>`;
    more = list.length > shown.length
      ? `<button id="more-btn" class="${BTN} px-3 py-1 text-sm">Show more (${list.length - shown.length} remaining)</button>`
      : `<span class="text-xs text-slate-400">${list.length} shown</span>`;
  }
  if (!list.length) body = '<tbody><tr><td colspan="6" class="p-6 text-center text-slate-400">No matching repositories</td></tr></tbody>';
  const allSel = shown.length > 0 && shown.every((r) => selected.has(r.repo_id));
  $('table').innerHTML = `<thead class="bg-slate-100 text-left text-xs uppercase text-slate-500 dark:bg-slate-800 dark:text-slate-400"><tr>
    <th class="p-2"><input type="checkbox" id="sel-all" ${allSel ? 'checked' : ''}/></th><th class="p-2">Repository</th><th class="p-2">Pushed</th><th class="p-2">Status</th><th class="p-2">Verified</th><th class="p-2">Notes</th></tr></thead>
    ${body}`;
  $('more').innerHTML = more;
  document.getElementById('more-btn')?.addEventListener('click', () => { groupView ? (groupLimit += GROUP_PAGE) : (limit += PAGE); renderTable(); });
  renderBulk();

  const byId = (id: string) => rows.find((r) => r.repo_id === id)!;
  const update = (id: string, patch: Partial<Row>) => { Object.assign(byId(id), patch); persist(); renderKpis(); renderNoise(); };
  const t = $('table');
  const syncMemberBoxes = () => t.querySelectorAll<HTMLInputElement>('[data-msel]').forEach((c) => {
    const ids = groupRows.get(c.dataset.msel!) ?? [];
    const n = ids.filter((r) => selected.has(r.repo_id)).length;
    c.checked = n > 0 && n === ids.length;
    c.indeterminate = n > 0 && n < ids.length;
  });
  syncMemberBoxes();
  t.querySelector('#sel-all')?.addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    shown.forEach((r) => (on ? selected.add(r.repo_id) : selected.delete(r.repo_id)));
    renderTable();
  });
  t.querySelectorAll<HTMLInputElement>('[data-sel]').forEach((c) => c.addEventListener('change', () => {
    c.checked ? selected.add(c.dataset.sel!) : selected.delete(c.dataset.sel!);
    syncMemberBoxes(); renderBulk();
  }));
  t.querySelectorAll<HTMLInputElement>('[data-msel]').forEach((c) => c.addEventListener('change', () => {
    (groupRows.get(c.dataset.msel!) ?? []).forEach((r) => (c.checked ? selected.add(r.repo_id) : selected.delete(r.repo_id)));
    renderTable();
  }));
  t.querySelectorAll<HTMLElement>('[data-toggle]').forEach((h) => h.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('a, input')) return;
    const login = h.dataset.toggle!;
    collapsed.has(login) ? collapsed.delete(login) : collapsed.add(login);
    renderTable();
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
  const b = `${BTN} px-2 py-1`;
  el.innerHTML = `<span class="font-medium">${selected.size} selected</span>
    <button data-bs="SAFE" class="${b}">Mark SAFE</button>
    <button data-bs="POTENTIAL_LEAK" class="${b}">Mark POTENTIAL_LEAK</button>
    <button data-bs="UNREVIEWED" class="${b}">Mark UNREVIEWED</button>
    <button data-bv="true" class="${b}">Verify</button>
    <button data-bv="false" class="${b}">Unverify</button>
    <button id="purge" class="${b} text-red-700 dark:text-red-400">Purge REMOVED${rows.some((r) => r.diff_status === 'REMOVED') ? '' : ' (none)'}</button>
    <button id="desel" class="text-xs text-indigo-700 dark:text-indigo-300">Clear selection</button>`;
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
initTheme();
loadDraft().then((d) => { if (d?.length) rows = d; }).catch(() => {}).finally(render);
