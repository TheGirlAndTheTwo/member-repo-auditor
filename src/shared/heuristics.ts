import type { RepoRecord } from './schema';

export const UNTOUCHED_FORK_MS = 5000;

export function isUntouchedFork(r: Pick<RepoRecord, 'is_fork' | 'pushed_at' | 'created_at'>): boolean {
  if (!r.is_fork) return false;
  const delta = new Date(r.pushed_at).getTime() - new Date(r.created_at).getTime();
  // Invalid/empty dates produce NaN -> not untouched
  return Math.abs(delta) <= UNTOUCHED_FORK_MS;
}

export function isEmptyRepo(r: Pick<RepoRecord, 'disk_usage_kb'>): boolean {
  return r.disk_usage_kb === 0;
}

export type AutoRule = 'untouched-fork' | 'empty-repo';

/** Returns a new array; only UNREVIEWED rows matching the rule are marked SAFE. Reports the count changed. */
export function autoTriage<T extends RepoRecord>(rows: T[], rule: AutoRule): { rows: T[]; changed: number } {
  const tag = rule === 'untouched-fork' ? '[Auto: Untouched Fork]' : '[Auto: Empty Repo]';
  const match = rule === 'untouched-fork' ? isUntouchedFork : isEmptyRepo;
  let changed = 0;
  const out = rows.map((r) => {
    if (r.triage_status !== 'UNREVIEWED' || !match(r)) return r;
    changed++;
    return {
      ...r,
      triage_status: 'SAFE' as const,
      verified: true,
      last_reviewed_push: r.pushed_at,
      notes: r.notes ? `${r.notes} ${tag}` : tag,
    };
  });
  return { rows: out, changed };
}
