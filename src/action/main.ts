import { appendFileSync, writeFileSync } from 'node:fs';
import { dateStamp, toCsv } from '../shared/schema';
import { Scanner, type TargetType } from '../shared/scanner';
import { buildSummary } from './summary';

// Inputs arrive as INPUT_* env vars (composite action / workflow env).
const env = (k: string) => (process.env[`INPUT_${k.toUpperCase()}`] ?? '').trim();

async function main() {
  const targetType = env('target_type') as TargetType;
  const target = env('target_name');
  const token = env('github_token');
  if (targetType !== 'organization' && targetType !== 'enterprise') throw new Error('target_type must be "organization" or "enterprise"');
  if (!target || !token) throw new Error('target_name and github_token are required');
  console.log(`::add-mask::${token}`);

  let last = 0;
  const result = await new Scanner({
    targetType, target, token,
    onLog: (m) => console.log(m),
    onProgress: (p) => {
      if (Date.now() - last < 5000 && p.scannedMembers < p.totalMembers) return;
      last = Date.now();
      console.log(`Scanned ${p.scannedMembers}/${p.totalMembers} members, ${p.reposFound} repos, rate limit remaining: ${p.rateLimitRemaining ?? 'n/a'}`);
    },
  }).scan();

  const file = `public-repos-scan-${dateStamp()}.csv`;
  writeFileSync(file, toCsv(result.records));
  console.log(`Wrote ${result.records.length} rows to ${file}`);

  const md = buildSummary(result.records, result.scannedMembers, result.membersWithRepos, `${targetType} ${target}`, result.failedLookups, result.memberErrors);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  else console.log(md);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `csv_path=${file}\n`);
}

main().catch((e) => { console.error(`::error::${e instanceof Error ? e.message : e}`); process.exit(1); });
