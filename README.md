# Member Public Repo Auditor

Audit public personal repositories owned by members of a GitHub org/enterprise.

- `src/shared` – CSV schema (14 columns, keyed by `repo_id`), GraphQL scanner, merge engine, heuristics
- `src/action` – CLI for the GitHub Action (CSV + `$GITHUB_STEP_SUMMARY`)
- `src/web` – client-side triage SPA (Vite + Tailwind + PapaParse), drafts in IndexedDB, PAT never persisted

## Usage
- Run **Scan public member repos** (workflow_dispatch). Provide `SCAN_TOKEN` secret (classic PAT, `read:org` / `read:enterprise`) or the `github_token` input.
- Download the CSV artifact and load it into the Pages app, or live-scan in the browser.
- In the app, repos are grouped under collapsible per-member sections (riskiest members first; toggle **Group by member** for a flat table). The header button switches Light / Dark / System theme.
- Enable Pages (Source: GitHub Actions) for `deploy-pages.yml`.
- Repository lookup failures do not stop the scan. The browser and Action summary report incomplete results with per-member diagnostics. Live merges preserve existing repositories for affected members instead of marking them removed. CSV files contain repository rows only, not failure diagnostics.
- If GitHub returns a partial member list with errors, the scan continues with available members and reports the errors. Live merges preserve all missing repositories because the affected members may be unknown.

## Dev
`npm ci && npm test && npm run dev`

See [CONTRIBUTING.md](CONTRIBUTING.md) for development checks and contribution guidance.
