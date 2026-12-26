import type { RepoRecord, Row } from './schema';

const t = (s: string) => (s ? new Date(s).getTime() : NaN);

export interface MergeSummary { added: number; updatedSinceReview: number; removed: number }

export function mergeScans(base: Row[], scan: RepoRecord[], incompleteMembers: ReadonlySet<string> = new Set(), preserveMissing = false): { rows: Row[]; summary: MergeSummary } {
  const baseById = new Map(base.map((r) => [r.repo_id, r]));
  const incompleteLogins = new Set([...incompleteMembers].map((login) => login.toLowerCase()));
  const seen = new Set<string>();
  const rows: Row[] = [];
  const summary: MergeSummary = { added: 0, updatedSinceReview: 0, removed: 0 };

  for (const n of scan) {
    seen.add(n.repo_id);
    const b = baseById.get(n.repo_id);
    if (!b) {
      summary.added++;
      rows.push({ ...n, triage_status: 'UNREVIEWED', verified: false, last_reviewed_push: '', notes: '', diff_status: 'NEW' });
      continue;
    }
    // Fields owned by GitHub are refreshed; audit fields come from the base state.
    const merged: Row = {
      ...b,
      user_login: n.user_login,
      repo_name: n.repo_name,
      repo_url: n.repo_url,
      description: n.description,
      disk_usage_kb: n.disk_usage_kb,
      primary_language: n.primary_language,
      is_fork: n.is_fork,
      created_at: n.created_at,
      pushed_at: n.pushed_at,
      diff_status: 'UNCHANGED',
    };
    const pushedLater = t(n.pushed_at) > t(b.pushed_at);
    const sinceReview = b.last_reviewed_push ? t(n.pushed_at) > t(b.last_reviewed_push) : false;
    if (pushedLater || (b.verified && sinceReview)) {
      if (b.verified || sinceReview) {
        merged.diff_status = 'UPDATED_SINCE_REVIEW';
        merged.verified = false;
        summary.updatedSinceReview++;
      } else {
        merged.diff_status = 'UPDATED_UNVERIFIED';
      }
    }
    rows.push(merged);
  }
  for (const b of base) {
    if (seen.has(b.repo_id)) continue;
    if (preserveMissing || incompleteLogins.has(b.user_login.toLowerCase())) {
      rows.push({ ...b });
      continue;
    }
    summary.removed++;
    rows.push({ ...b, diff_status: 'REMOVED' });
  }
  return { rows, summary };
}
