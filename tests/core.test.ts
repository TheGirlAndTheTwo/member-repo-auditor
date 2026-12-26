import { describe, expect, it } from 'vitest';
import { parseCsv, toCsv, type RepoRecord, type Row } from '../src/shared/schema';
import { mergeScans } from '../src/shared/merge';
import { autoTriage, isUntouchedFork } from '../src/shared/heuristics';
import { filterMembers, Scanner } from '../src/shared/scanner';
import { buildSummary } from '../src/action/summary';
import { groupByMember } from '../src/web/filters';
import { scanMessage } from '../src/web/scan';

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
  it('preserves missing repos only for members with incomplete lookups', () => {
    const retained = { ...base, repo_id: 'retained' };
    const { rows, summary } = mergeScans([base, retained, rec({ repo_id: 'removed', user_login: 'b' })],
      [rec({ pushed_at: '2024-03-01T00:00:00Z' })], new Set(['a']));
    expect(rows.find((r) => r.repo_id === 'retained')).toEqual(retained);
    expect(rows.find((r) => r.repo_id === '1')?.diff_status).toBe('UPDATED_SINCE_REVIEW');
    expect(rows.find((r) => r.repo_id === 'removed')?.diff_status).toBe('REMOVED');
    expect(summary.removed).toBe(1);
  });
  it('compares failed member logins case-insensitively', () => {
    const alice = rec({ user_login: 'Alice' });
    const { rows, summary } = mergeScans([alice, rec({ repo_id: '2', user_login: 'bob' })], [], new Set(['alice']));
    expect(rows[0]).toEqual(alice);
    expect(rows[1].diff_status).toBe('REMOVED');
    expect(summary.removed).toBe(1);
  });
  it('preserves all missing repositories when member enumeration is incomplete', () => {
    const alice = rec({ user_login: 'alice' });
    const bob = rec({ repo_id: '2', user_login: 'bob' });
    const { rows, summary } = mergeScans([alice, bob], [rec({ repo_id: '3', user_login: 'alice' })], new Set(), true);
    expect(rows).toEqual(expect.arrayContaining([alice, bob]));
    expect(summary).toMatchObject({ added: 1, removed: 0 });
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
    const m = filterMembers([{ login: 'bob' }, { login: 'dependabot[bot]' }, { login: 'eve_corp' }, null]);
    expect(m.map((x) => x.login)).toEqual(['bob']);
  });
  it('resolves enterprise accounts to their personal user', () => {
    const acct = (user: { login: string; databaseId?: number } | null) => ({ __typename: 'EnterpriseUserAccount', user });
    const m = filterMembers([acct({ login: 'alice', databaseId: 7 }), acct(null), acct({ login: 'eve_corp' }), { __typename: 'User', login: 'alice' }]);
    expect(m).toEqual([{ login: 'alice', databaseId: 7 }]);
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
    expect(res.failedLookups).toEqual([]);
    expect(scanMessage(res)).toBe('');
  });

  const repo = { databaseId: 1, name: 'r', url: 'https://github.com/alice/r', isFork: false, createdAt: '2024-01-01T00:00:00Z', pushedAt: null, diskUsage: 0, primaryLanguage: null, description: null };
  const page = (nodes: any[], hasNextPage = false) => ({ data: { user: { repositories: { nodes, pageInfo: { hasNextPage, endCursor: hasNextPage ? 'next' : null } } } } });
  const members = { data: { organization: { membersWithRole: { totalCount: 2, nodes: [{ login: 'alice' }, { login: 'bob' }], pageInfo: { hasNextPage: false, endCursor: null } } } } };

  it('continues with partial member data, reports errors, and protects missing repositories', async () => {
    const partial = { data: { enterprise: { members: { totalCount: 2, nodes: [{ __typename: 'User', login: 'alice' }, { __typename: 'EnterpriseUserAccount', user: null }], pageInfo: { hasNextPage: false, endCursor: null } } } }, errors: [{ message: 'Cannot read member' }] };
    const queue = [partial, page([repo])];
    const result = await new Scanner({
      targetType: 'enterprise', target: 'e', token: 't',
      fetchImpl: async () => new Response(JSON.stringify(queue.shift())),
    }).scan();
    expect(result.records.map((r) => r.user_login)).toEqual(['alice']);
    expect(result.memberErrors).toEqual(['Cannot read member']);
    expect(scanMessage(result)).toContain('Scan incomplete: could not retrieve the complete member list');
    expect(scanMessage(result)).toContain('Cannot read member');
    const bob = rec({ repo_id: '2', user_login: 'bob' });
    expect(mergeScans([bob], result.records, new Set(), result.memberErrors.length > 0).rows).toContainEqual(bob);
    expect(buildSummary(result.records, 1, 1, 'enterprise e', result.failedLookups, result.memberErrors)).toContain('Cannot read member');
  });

  it('does not report an empty partial member list as a successful scan', async () => {
    const response = { data: { enterprise: { members: { totalCount: 1, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }, errors: [{ message: 'Member unavailable' }] };
    const result = await new Scanner({
      targetType: 'enterprise', target: 'e', token: 't',
      fetchImpl: async () => new Response(JSON.stringify(response)),
    }).scan();
    expect(scanMessage(result)).toContain('Member unavailable');
    expect(scanMessage(result)).not.toContain('Scan finished');
  });

  it.each([
    { name: 'missing user', responses: [{ data: { user: null }, errors: [{ message: 'User unavailable' }] }], ids: ['2'], diagnostic: 'User unavailable' },
    { name: 'missing repositories', responses: [{ data: { user: { repositories: null } } }], ids: ['2'], diagnostic: 'no data' },
    { name: 'missing data', responses: [{ data: null }], ids: ['2'], diagnostic: 'no data' },
    { name: 'later-page failure', responses: [page([repo], true), { data: null, errors: [{ message: 'Page unavailable' }] }], ids: ['1', '2'], diagnostic: 'Page unavailable' },
    { name: 'partial GraphQL data', responses: [{ ...page([repo]), errors: [{ message: 'Field unavailable' }] }], ids: ['1', '2'], diagnostic: 'Field unavailable' },
    { name: 'network failure', responses: [new Error('Network unavailable')], ids: ['2'], diagnostic: 'Network unavailable' },
    { name: 'HTTP failure', responses: [{ status: 404 }], ids: ['2'], diagnostic: 'GitHub GraphQL request failed: HTTP 404' },
    { name: 'exhausted HTTP retries', responses: Array.from({ length: 5 }, () => ({ status: 503 })), ids: ['2'], diagnostic: 'GitHub GraphQL request failed: HTTP 503' },
  ])('continues after $name and retains diagnostics and successful results', async ({ responses, ids, diagnostic }) => {
    const queue: any[] = [members, ...responses, page([{ ...repo, databaseId: 2 }])];
    const requests: any[] = [];
    const logs: string[] = [];
    const progress: any[] = [];
    const result = await new Scanner({
      targetType: 'organization', target: 'o', token: 't',
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)).variables);
        const response = queue.shift();
        if (response instanceof Error) throw response;
        return new Response(JSON.stringify(response), { status: response.status ?? 200 });
      },
      onLog: (m) => logs.push(m), onProgress: (p) => progress.push(p),
      sleep: async () => {},
    }).scan();
    expect(result.records.map((r) => r.repo_id)).toEqual(ids);
    expect(result.failedLookups).toEqual([{ login: 'alice', message: diagnostic }]);
    expect(requests.at(-1)).toMatchObject({ login: 'bob' });
    expect(progress.at(-1)).toMatchObject({ scannedMembers: 2, totalMembers: 2, reposFound: ids.length });
    expect(logs.join('\n')).toContain(`alice: ${diagnostic}`);
    expect(scanMessage(result)).toContain('Scan incomplete: 1 repository lookup(s) failed');
    expect(scanMessage(result)).toContain(`alice: ${diagnostic}`);
    expect(scanMessage(result)).not.toContain('Scan finished');
  });

  it.each([false, true])('distinguishes empty success from empty incomplete scans (failed: %s)', async (failed) => {
    const queue = [members, failed ? { data: null } : page([]), page([])];
    const result = await new Scanner({
      targetType: 'organization', target: 'o', token: 't',
      fetchImpl: async () => new Response(JSON.stringify(queue.shift())),
    }).scan();
    expect(result.records).toEqual([]);
    expect(result.failedLookups).toHaveLength(failed ? 1 : 0);
    expect(scanMessage(result)).toContain(failed ? 'Scan incomplete' : 'Scan finished: 2 members scanned');
    expect(scanMessage(result).includes('no public repositories found')).toBe(!failed);
  });

  it('does not swallow cancellation while looking up repositories', async () => {
    let calls = 0;
    const scan = new Scanner({
      targetType: 'organization', target: 'o', token: 't',
      fetchImpl: async () => {
        if (++calls > 1) throw new DOMException('Scan aborted', 'AbortError');
        return new Response(JSON.stringify(members));
      },
    }).scan();
    await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(2);
  });

  it('retains every diagnostic when all member lookups fail', async () => {
    const queue = [members, { data: null, errors: [{ message: 'First failure' }] }, { data: null, errors: [{ message: 'Second failure' }] }];
    const result = await new Scanner({
      targetType: 'organization', target: 'o', token: 't',
      fetchImpl: async () => new Response(JSON.stringify(queue.shift())),
    }).scan();
    expect(result).toMatchObject({
      records: [], scannedMembers: 2, membersWithRepos: 0,
      failedLookups: [{ login: 'alice', message: 'First failure' }, { login: 'bob', message: 'Second failure' }],
    });
    expect(scanMessage(result)).toContain('Scan incomplete: 2 repository lookup(s) failed');
    expect(scanMessage(result)).toContain('alice: First failure; bob: Second failure');
  });
});

describe('summary', () => {
  it('renders sections', () => {
    const md = buildSummary([rec(), rec({ repo_id: '2', is_fork: true, pushed_at: '2024-01-01T00:00:00Z', disk_usage_kb: 0 })], 3, 1, 'organization o');
    expect(md).toContain('Untouched forks | 1');
    expect(md).toContain('[r](https://github.com/a/r)');
  });
  it('reports incomplete scans with diagnostics even when no repositories were found', () => {
    const md = buildSummary([], 2, 0, 'organization o', [{ login: 'alice', message: 'User unavailable' }]);
    expect(md).toContain('Scan incomplete: 1 repository lookup(s) failed');
    expect(md).toContain('alice: User unavailable');
    expect(buildSummary([], 2, 0, 'organization o')).not.toContain('Scan incomplete');
  });
});
