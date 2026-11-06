import Papa from 'papaparse';

export type TriageStatus = 'UNREVIEWED' | 'SAFE' | 'POTENTIAL_LEAK';
export type DiffStatus = 'NEW' | 'UNCHANGED' | 'UPDATED_SINCE_REVIEW' | 'UPDATED_UNVERIFIED' | 'REMOVED';

export const CSV_COLUMNS = [
  'repo_id', 'user_login', 'repo_name', 'repo_url', 'is_fork', 'created_at', 'pushed_at',
  'disk_usage_kb', 'primary_language', 'description', 'triage_status', 'verified',
  'last_reviewed_push', 'notes',
] as const;

export interface RepoRecord {
  repo_id: string;
  user_login: string;
  repo_name: string;
  repo_url: string;
  is_fork: boolean;
  created_at: string;
  pushed_at: string;
  disk_usage_kb: number;
  primary_language: string;
  description: string;
  triage_status: TriageStatus;
  verified: boolean;
  last_reviewed_push: string;
  notes: string;
}

/** Runtime row: a record plus the transient diff flag (never exported). */
export type Row = RepoRecord & { diff_status?: DiffStatus };

const STATUSES: TriageStatus[] = ['UNREVIEWED', 'SAFE', 'POTENTIAL_LEAK'];

export function toCsv(records: RepoRecord[]): string {
  const data = records.map((r) => CSV_COLUMNS.map((c) => String(r[c] ?? '')));
  return Papa.unparse({ fields: [...CSV_COLUMNS], data }, { newline: '\n' }) + '\n';
}

export function parseCsv(text: string): RepoRecord[] {
  const res = Papa.parse<Record<string, string>>(text.replace(/^\uFEFF/, ''), {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });
  const missing = CSV_COLUMNS.filter((c) => !res.meta.fields?.includes(c));
  if (missing.length) throw new Error(`CSV is missing columns: ${missing.join(', ')}`);
  return res.data.map((r) => {
    const status = (r.triage_status || '').trim().toUpperCase() as TriageStatus;
    return {
      repo_id: r.repo_id.trim(),
      user_login: r.user_login,
      repo_name: r.repo_name,
      repo_url: r.repo_url,
      is_fork: r.is_fork.trim().toLowerCase() === 'true',
      created_at: r.created_at,
      pushed_at: r.pushed_at,
      disk_usage_kb: Number.parseInt(r.disk_usage_kb, 10) || 0,
      primary_language: r.primary_language,
      description: r.description,
      triage_status: STATUSES.includes(status) ? status : 'UNREVIEWED',
      verified: r.verified.trim().toLowerCase() === 'true',
      last_reviewed_push: r.last_reviewed_push,
      notes: r.notes,
    };
  });
}

export function stripTransient(row: Row): RepoRecord {
  const out = {} as Record<string, unknown>;
  for (const c of CSV_COLUMNS) out[c] = row[c];
  return out as unknown as RepoRecord;
}

export function dateStamp(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}
