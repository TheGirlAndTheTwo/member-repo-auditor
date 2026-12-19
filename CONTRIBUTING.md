# Contributing

Thank you for helping improve Member Public Repo Auditor.

## Issues

Use the bug report or enhancement request template when opening an issue. For larger changes, open an issue first to discuss the approach.

Do not include tokens, credentials, private repository information, or other sensitive data in issues, pull requests, logs, or screenshots. Use redacted or synthetic examples.

## Development

Use Node.js 22 and npm:

```sh
npm ci
npm test
npm run typecheck
npm run build:web
npm run build:action
```

Run `npm run dev` to start the web app locally. The scanner and shared logic are in `src/shared`, the GitHub Action is in `src/action`, and the web app is in `src/web`.

## Pull requests

1. Create a branch for your change.
2. Keep the change focused, add or update tests as appropriate, and update relevant documentation.
3. Run the relevant checks above.
4. Open a pull request using the template, describe the change and how you tested it, and link any related issue.

If a check cannot be run, explain why in the pull request.
