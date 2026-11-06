import type { Row } from '../shared/schema';
import { isUntouchedFork } from '../shared/heuristics';

export interface Filters {
  q: string;
  triage: 'ALL' | 'UNREVIEWED' | 'SAFE' | 'POTENTIAL_LEAK';
  verified: 'ALL' | 'VERIFIED' | 'UNVERIFIED';
  diff: 'ALL' | 'NEW' | 'UPDATED_SINCE_REVIEW' | 'REMOVED';
  fork: 'ALL' | 'ORIGINAL_ONLY' | 'MODIFIED_FORKS_ONLY' | 'UNTOUCHED_FORKS';
  attention: boolean;
}

export const defaultFilters = (): Filters => ({ q: '', triage: 'ALL', verified: 'ALL', diff: 'ALL', fork: 'ALL', attention: false });

export const needsAttention = (r: Row) => r.triage_status === 'UNREVIEWED' || r.diff_status === 'UPDATED_SINCE_REVIEW';

export function applyFilters(rows: Row[], f: Filters): Row[] {
  const q = f.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (q && !`${r.user_login} ${r.repo_name} ${r.description} ${r.notes}`.toLowerCase().includes(q)) return false;
    if (f.triage !== 'ALL' && r.triage_status !== f.triage) return false;
    if (f.verified === 'VERIFIED' && !r.verified) return false;
    if (f.verified === 'UNVERIFIED' && r.verified) return false;
    if (f.diff !== 'ALL' && r.diff_status !== f.diff) return false;
    if (f.attention && !needsAttention(r)) return false;
    const untouched = isUntouchedFork(r);
    if (f.fork === 'ORIGINAL_ONLY' && r.is_fork) return false;
    if (f.fork === 'MODIFIED_FORKS_ONLY' && !(r.is_fork && !untouched)) return false;
    if (f.fork === 'UNTOUCHED_FORKS' && !untouched) return false;
    return true;
  });
}
