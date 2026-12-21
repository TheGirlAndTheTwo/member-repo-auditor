import type { ScanResult } from '../shared/scanner';

export function scanMessage(result: ScanResult): string {
  if (result.failedLookups.length) {
    const details = result.failedLookups.map((f) => `${f.login}: ${f.message}`).join('; ');
    return `Scan incomplete: ${result.failedLookups.length} repository lookup(s) failed across ${result.scannedMembers} members scanned. Found ${result.records.length} public repositories; results may be incomplete. ${details}`;
  }
  return result.records.length ? '' : `Scan finished: ${result.scannedMembers} members scanned (after bot/EMU filtering), no public repositories found.`;
}
