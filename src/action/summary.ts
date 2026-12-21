import type { RepoRecord } from '../shared/schema';
import { isEmptyRepo, isUntouchedFork } from '../shared/heuristics';
import type { FailedLookup } from '../shared/scanner';

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function buildSummary(records: RepoRecord[], totalMembers: number, membersWithRepos: number, title: string, failedLookups: FailedLookup[] = [], memberErrors: string[] = []): string {
  const empty = records.filter(isEmptyRepo).length;
  const untouched = records.filter((r) => isUntouchedFork(r)).length;
  const modifiedForks = records.filter((r) => r.is_fork && !isUntouchedFork(r)).length;
  const originals = records.filter((r) => !r.is_fork);

  const counts = new Map<string, number>();
  for (const r of originals) counts.set(r.user_login, (counts.get(r.user_login) ?? 0) + 1);
  const topMembers = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10);
  const recent = [...originals].sort((a, b) => b.pushed_at.localeCompare(a.pushed_at)).slice(0, 10);

  const L: string[] = [];
  L.push(`# Public Repo Audit: ${esc(title)}`, '');
  if (memberErrors.length) {
    L.push('**Scan incomplete: could not retrieve the complete member list. Results may be incomplete.**', '');
    for (const error of memberErrors) L.push(`- ${esc(error)}`);
    L.push('');
  }
  if (failedLookups.length) {
    L.push(`**Scan incomplete: ${failedLookups.length} repository lookup(s) failed. Results may be incomplete.**`, '');
    for (const f of failedLookups) L.push(`- ${esc(f.login)}: ${esc(f.message)}`);
    L.push('');
  }
  L.push('## Overview', '',
    '| Metric | Value |', '| --- | ---: |',
    `| Members scanned | ${totalMembers} |`,
    `| Members with ≥1 public repo | ${membersWithRepos} |`,
    `| Total public repos found | ${records.length} |`, '',
    '## Noise Breakdown', '', '| Category | Count |', '| --- | ---: |',
    `| Original repos | ${originals.length} |`,
    `| Modified forks | ${modifiedForks} |`,
    `| Untouched forks | ${untouched} |`,
    `| Empty repos (0 KB) | ${empty} |`, '',
    '## Top 10 Members by Original Public Repos', '', '| Member | Original repos |', '| --- | ---: |');
  for (const [login, n] of topMembers) L.push(`| [${esc(login)}](https://github.com/${encodeURIComponent(login)}) | ${n} |`);
  if (!topMembers.length) L.push('| _none_ | |');
  L.push('', '## Top 10 Recently Pushed Original Repos', '', '| Repository | Owner | Last pushed |', '| --- | --- | --- |');
  for (const r of recent) L.push(`| [${esc(r.repo_name)}](${r.repo_url}) | ${esc(r.user_login)} | ${r.pushed_at} |`);
  if (!recent.length) L.push('| _none_ | | |');
  return L.join('\n') + '\n';
}
