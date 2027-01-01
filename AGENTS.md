# Agyvora development policy

Use Node 22.13.0+ and OpenCode V2. Read [CONTRIBUTING.md](docs/CONTRIBUTING.md) and [SECURITY.md](docs/SECURITY.md).
Protect local changes. Check the branch, index and untracked paths first. Use short branches and an explicit
path list for commits. Keep code, commits and maintenance docs in English. Keep localized READMEs
in `docs/i18n/` in sync with the English README. Put translated UI text in the message catalog.
Run `npm run docs:sync` and update the required companion documents before committing.

Reproduce behavior with a failing test. Run `npm run check`, `npm test` and `npm run pack:check`.
Use temporary homes, loopback and synthetic providers. Never test against a subscription or personal config.
Report commit IDs, scope, commands, exit codes, test counts, skips and missing native coverage.
Check [architecture](docs/architecture.md) and the review policy in [Contributing](docs/CONTRIBUTING.md).
Preserve public exports, version policy and existing authorization.
Run `npm run ready -- plan` before changing scope. Never claim a local review is a release approval.

Request explicit authorization before model reviews, installations, personal settings changes, trust enrollment,
background jobs, Git writes or publication. Give independent reviewers only a sanitized diff and evidence for
the exact candidate. Never forward another verdict, private files or session logs. Review is separate from approval.
