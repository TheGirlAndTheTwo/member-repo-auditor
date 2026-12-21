import { describe, expect, it } from 'vitest';
import { parseCsv, toCsv, type RepoRecord, type Row } from '../src/shared/schema';
import { mergeScans } from '../src/shared/merge';
import { autoTriage, isUntouchedFork } from '../src/shared/heuristics';
import { filterMembers, Scanner } from '../src/shared/scanner';
import { buildSummary } from '../src/action/summary';
import { groupByMember } from '../src/web/filters';

const rec = (o: Partial<RepoRecord> = {}): RepoRecord => ({
  repo_id: '1', user_login: 'a', repo_name: 'r', repo_url: 'https://github.com/a/r', is_fork: false,
  created_at: '2024-01-01T00:00:00Z', pushed_at: '2024-02-01T00:00:00Z', disk_usage_kb: 10, primary_language: 'Go',
  description: 'x', triage_status: 'UNREVIEWED', verified: false, last_reviewed_push: '', notes: '', ...o,
});

describe('csv', () => {
  it('round-trips tricky values', () => {
    const r = rec({ description: 'a, "quoted"\nline', notes: 'n,1' });
    expect(parseCsv(toCsv([r]))).toEqual([r]);
  });
  it('rejects missing columns', () => expect(() => parseCsv('repo_id\n1')).toThrow(/missing/));
});

describe('merge', () => {
  const base = rec({ triage_status: 'SAFE', verified: true, last_reviewed_push: '2024-02-01T00:00:00Z', notes: 'ok' });
  it('NEW', () => {
    const { rows, summary } = mergeScans([], [rec({ triage_status: 'SAFE', verified: true })]);
    expect(rows[0]).toMatchObject({ diff_status: 'NEW', triage_status: 'UNREVIEWED', verified: false });
    expect(summary.added).toBe(1);
  });
  it('UNCHANGED keeps audit fields, refreshes metadata', () => {
    const { rows } = mergeScans([base], [rec({ repo_name: 'renamed', description: 'new' })]);
    expect(rows[0]).toMatchObject({ diff_status: 'UNCHANGED', repo_name: 'renamed', description: 'new', verified: true, notes: 'ok' });
  });
  it('UPDATED_SINCE_REVIEW resets verified', () => {
    const { rows, summary } = mergeScans([base], [rec({ pushed_at: '2024-03-01T00:00:00Z' })]);
    expect(rows[0]).toMatchObject({ diff_status: 'UPDATED_SINCE_REVIEW', verified: false, triage_status: 'SAFE', notes: 'ok' });
    expect(summary.updatedSinceReview).toBe(1);
  });
  it('UPDATED_UNVERIFIED when never verified', () => {
    const { rows } = mergeScans([rec()], [rec({ pushed_at: '2024-03-01T00:00:00Z' })]);
    expect(rows[0].diff_status).toBe('UPDATED_UNVERIFIED');
  });
  it('REMOVED', () => {
    const { rows, summary } = mergeScans([base], []);
    expect(rows[0].diff_status).toBe('REMOVED');
    expect(summary.removed).toBe(1);
  });
});

describe('heuristics', () => {
  it('untouched fork within 5s', () => {
    expect(isUntouchedFork(rec({ is_fork: true, pushed_at: '2024-01-01T00:00:05Z' }))).toBe(true);
    expect(isUntouchedFork(rec({ is_fork: true, pushed_at: '2024-01-01T00:00:06Z' }))).toBe(false);
    expect(isUntouchedFork(rec({ is_fork: false, pushed_at: '2024-01-01T00:00:00Z' }))).toBe(false);
  });
  it('autoTriage only touches UNREVIEWED matches', () => {
    const rows = [rec({ repo_id: '1', disk_usage_kb: 0, notes: 'n' }), rec({ repo_id: '2', disk_usage_kb: 0, triage_status: 'POTENTIAL_LEAK' }), rec({ repo_id: '3' })];
    const r = autoTriage(rows, 'empty-repo');
    expect(r.changed).toBe(1);
    expect(r.rows[0]).toMatchObject({ triage_status: 'SAFE', verified: true, last_reviewed_push: rows[0].pushed_at, notes: 'n [Auto: Empty Repo]' });
    expect(r.rows[1].triage_status).toBe('POTENTIAL_LEAK');
  });
});

describe('groupByMember', () => {
  it('groups and sorts riskiest first, then by login', () => {
    const row = (id: string, user_login: string, o: Partial<RepoRecord> = {}): Row =>
      ({ ...rec({ repo_id: id, user_login, triage_status: 'SAFE', ...o }), diff_status: 'UNCHANGED' });
    const groups = groupByMember([
      row('1', 'zed'), row('2', 'bob'), row('3', 'amy', { triage_status: 'UNREVIEWED' }),
      row('4', 'carl', { triage_status: 'POTENTIAL_LEAK' }), row('5', 'Ann'), row('6', 'amy'),
    ]);
    expect(groups.map((g) => g.login)).toEqual(['carl', 'amy', 'Ann', 'bob', 'zed']);
    expect(groups[0]).toMatchObject({ leaks: 1, attention: 0 });
    expect(groups[1]).toMatchObject({ leaks: 0, attention: 1 });
    expect(groups[1].rows.map((r) => r.repo_id)).toEqual(['3', '6']);
  });
});

describe('scanner', () => {
  it('filters bots and EMU', () => {
    const m = filterMembers([{ login: 'bob' }, { login: 'dependabot[bot]' }, { login: 'eve_corp' }, { login: 'x', __typename: 'EnterpriseUserAccount' }, null]);
    expect(m.map((x) => x.login)).toEqual(['bob']);
  });
  it('pages, maps repos, and sleeps on low rate limit', async () => {
    const rl = (remaining: number) => ({ remaining, resetAt: new Date(Date.now() + 1000).toISOString(), cost: 1 });
    const node = (id: number) => ({ databaseId: id, name: `r${id}`, url: `https://github.com/bob/r${id}`, isFork: false, createdAt: '2024-01-01T00:00:00Z', pushedAt: null, diskUsage: null, primaryLanguage: null, description: null });
    const responses: any[] = [
      { data: { rateLimit: rl(5000), organization: { membersWithRole: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ login: 'bob' }, { login: 'bot[bot]' }] } } } },
      { data: { rateLimit: rl(10), user: { repositories: { pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: [node(1)] } } } },
      { data: { rateLimit: rl(4000), user: { repositories: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node(2)] } } } },
    ];
    const sleeps: number[] = [];
    const progress: any[] = [];
    const res = await new Scanner({
      targetType: 'organization', target: 'o', token: 't',
      fetchImpl: (async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => responses.shift() })) as any,
      sleep: async (ms) => { sleeps.push(ms); }, onProgress: (p) => progress.push(p),
    }).scan();
    expect(res.records.map((r) => r.repo_id)).toEqual(['1', '2']);
    expect(res.records[0]).toMatchObject({ pushed_at: '2024-01-01T00:00:00Z', disk_usage_kb: 0, primary_language: '' });
    expect(sleeps.length).toBe(1);
    expect(progress.at(-1)).toMatchObject({ scannedMembers: 1, totalMembers: 1, reposFound: 2 });
    expect(res.membersWithRepos).toBe(1);
  });
});

describe('summary', () => {
  it('renders sections', () => {
    const md = buildSummary([rec(), rec({ repo_id: '2', is_fork: true, pushed_at: '2024-01-01T00:00:00Z', disk_usage_kb: 0 })], 3, 1, 'organization o');
    expect(md).toContain('Untouched forks | 1');
    expect(md).toContain('[r](https://github.com/a/r)');
  });
});
