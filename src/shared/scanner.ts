import type { RepoRecord } from './schema';

export type TargetType = 'organization' | 'enterprise';

export interface Progress {
  scannedMembers: number;
  totalMembers: number;
  reposFound: number;
  rateLimitRemaining: number | null;
}

export interface ScanOptions {
  targetType: TargetType;
  target: string;
  token: string;
  onProgress?: (p: Progress) => void;
  onLog?: (msg: string) => void;
  signal?: AbortSignal;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  rateLimitFloor?: number;
}

export interface Member { login: string; databaseId: number | null }

export interface FailedLookup { login: string; message: string }

export interface ScanResult {
  records: RepoRecord[];
  totalMembers: number;
  scannedMembers: number;
  membersWithRepos: number;
  failedLookups: FailedLookup[];
  memberErrors: string[];
}

interface RateLimit { remaining: number; resetAt: string; cost: number }

const ORG_QUERY = `query($target: String!, $cursor: String) {
  rateLimit { remaining resetAt cost }
  organization(login: $target) {
    membersWithRole(first: 100, after: $cursor) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { login databaseId }
    }
  }
}`;

const ENT_QUERY = `query($target: String!, $cursor: String) {
  rateLimit { remaining resetAt cost }
  enterprise(slug: $target) {
    members(first: 100, after: $cursor) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on User { login databaseId }
        ... on EnterpriseUserAccount { user { login databaseId } }
      }
    }
  }
}`;

const REPO_QUERY = `query($login: String!, $repoCursor: String) {
  rateLimit { remaining resetAt cost }
  user(login: $login) {
    repositories(privacy: PUBLIC, ownerAffiliations: OWNER, first: 100, after: $repoCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        databaseId name url isFork createdAt pushedAt diskUsage
        primaryLanguage { name }
        description
      }
    }
  }
}`;

/** Bots and EMU accounts (EMU logins are `name_shortcode`; classic logins cannot contain `_`). */
export function isExcludedLogin(login: string): boolean {
  return /\[bot\]/i.test(login) || login.includes('_');
}

type MemberNode = { __typename?: string; login?: string; databaseId?: number | null; user?: { login?: string; databaseId?: number | null } | null };

export function filterMembers(nodes: Array<MemberNode | null>): Member[] {
  const out: Member[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    // Enterprise members usually come back as EnterpriseUserAccount; the personal account is the linked user.
    const n = node?.__typename === 'EnterpriseUserAccount' ? node.user : node;
    if (!n?.login || isExcludedLogin(n.login) || seen.has(n.login)) continue;
    seen.add(n.login);
    out.push({ login: n.login, databaseId: n.databaseId ?? null });
  }
  return out;
}

type GqlResult<T> = { data: T | null; errors?: Array<{ message: string; type?: string }> };

export class Scanner {
  private remaining: number | null = null;
  constructor(private o: ScanOptions) {}

  private async gql<T>(query: string, variables: Record<string, unknown>): Promise<{ data: T | null; errors?: Array<{ message: string; type?: string }> }> {
    const o = this.o;
    const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      if (o.signal?.aborted) throw new DOMException('Scan aborted', 'AbortError');
      const res = await (o.fetchImpl ?? fetch)(o.endpoint ?? 'https://api.github.com/graphql', {
        method: 'POST',
        headers: { Authorization: `bearer ${o.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: o.signal,
      });
      if (res.status === 401) throw new Error('GitHub rejected the token (401). Check the PAT and its scopes.');
      if ((res.status >= 500 || res.status === 403 || res.status === 429) && attempt < 4) {
        const retry = Number(res.headers.get('retry-after'));
        await sleep((retry > 0 ? retry : 2 ** attempt * 2) * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`GitHub GraphQL request failed: HTTP ${res.status}`);
      const json = (await res.json()) as { data: (T & { rateLimit?: RateLimit }) | null; errors?: Array<{ message: string; type?: string }> };
      const rl = json.data?.rateLimit;
      if (rl) {
        this.remaining = rl.remaining;
        if (rl.remaining < (o.rateLimitFloor ?? 50)) {
          const wait = Math.max(0, new Date(rl.resetAt).getTime() - (o.now ?? Date.now)()) + 1000;
          o.onLog?.(`Rate limit low (${rl.remaining}); sleeping ${Math.ceil(wait / 1000)}s until ${rl.resetAt}`);
          await sleep(wait);
        }
      }
      return json as { data: T | null; errors?: Array<{ message: string; type?: string }> };
    }
  }

  async listMembers(): Promise<{ members: Member[]; total: number; memberErrors: string[] }> {
    const { targetType, target } = this.o;
    const members: Member[] = [];
    const memberErrors: string[] = [];
    let total = 0;
    let cursor: string | null = null;
    for (;;) {
      type Conn = { totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: any[] };
      const res: GqlResult<{ organization?: { membersWithRole: Conn } | null; enterprise?: { members: Conn } | null }> = await this.gql(
        targetType === 'organization' ? ORG_QUERY : ENT_QUERY, { target, cursor });
      const { data, errors } = res;
      const conn = targetType === 'organization' ? data?.organization?.membersWithRole : data?.enterprise?.members;
      if (!conn) throw new Error(`Could not read ${targetType} "${target}": ${errors?.map((e) => e.message).join('; ') || 'not found or insufficient token scope'}`);
      if (errors?.length) memberErrors.push(...errors.map((e) => e.message));
      total = conn.totalCount;
      members.push(...filterMembers(conn.nodes));
      if (!conn.pageInfo.hasNextPage) break;
      cursor = conn.pageInfo.endCursor;
    }
    return { members, total, memberErrors };
  }

  async scan(): Promise<ScanResult> {
    const { members, total, memberErrors } = await this.listMembers();
    this.o.onLog?.(`Found ${total} members (${members.length} after bot/EMU filtering)`);
    const records: RepoRecord[] = [];
    const failedLookups: FailedLookup[] = [];
    const failed = (login: string, message: string) => {
      failedLookups.push({ login, message });
      this.o.onLog?.(`Incomplete lookup for ${login}: ${message}`);
    };
    let scanned = 0;
    let withRepos = 0;
    const emit = () => this.o.onProgress?.({ scannedMembers: scanned, totalMembers: members.length, reposFound: records.length, rateLimitRemaining: this.remaining });
    emit();
    for (const m of members) {
      const before = records.length;
      let cursor: string | null = null;
      for (;;) {
        type RepoNode = { databaseId: number; name: string; url: string; isFork: boolean; createdAt: string; pushedAt: string | null; diskUsage: number | null; primaryLanguage: { name: string } | null; description: string | null };
        let res: GqlResult<{ user: { repositories: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<RepoNode | null> } } | null }>;
        try {
          res = await this.gql(REPO_QUERY, { login: m.login, repoCursor: cursor });
        } catch (e) {
          if (this.o.signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e;
          failed(m.login, e instanceof Error ? e.message : String(e));
          break;
        }
        const { data, errors } = res;
        const repos = data?.user?.repositories;
        if (!repos) {
          failed(m.login, errors?.map((e) => e.message).join('; ') || 'no data');
          break;
        }
        if (errors?.length) failed(m.login, errors.map((e) => e.message).join('; '));
        for (const r of repos.nodes) {
          if (!r) continue;
          records.push({
            repo_id: String(r.databaseId),
            user_login: m.login,
            repo_name: r.name,
            repo_url: r.url,
            is_fork: r.isFork,
            created_at: r.createdAt,
            pushed_at: r.pushedAt ?? r.createdAt,
            disk_usage_kb: r.diskUsage ?? 0,
            primary_language: r.primaryLanguage?.name ?? '',
            description: r.description ?? '',
            triage_status: 'UNREVIEWED',
            verified: false,
            last_reviewed_push: '',
            notes: '',
          });
        }
        if (!repos.pageInfo.hasNextPage) break;
        cursor = repos.pageInfo.endCursor;
      }
      scanned++;
      if (records.length > before) withRepos++;
      emit();
    }
    return { records, totalMembers: members.length, scannedMembers: scanned, membersWithRepos: withRepos, failedLookups, memberErrors };
  }
}
