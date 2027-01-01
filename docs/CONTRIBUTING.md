# Contributing to Agyvora

After publishing, download the public npm tarball and compare it byte for byte with the GitHub
asset. Confirm npm `dist.integrity` against the asset's SHA-512. Only then mark the exact version
as verified in the release notes and include the `sha512-` value. Keep the SHA-256 asset for manual installs.

Follow the [community guidelines](CODE_OF_CONDUCT.md). Report sensitive issues privately as
described in [SECURITY.md](SECURITY.md). Use synthetic examples in public issues and pull requests.

Use Node 22.13.0+ (22 or 24 LTS), the npm bundled with Node, Git, tar and a compatible OpenCode V2
executable on PATH. Run `npm ci --ignore-scripts`. OpenCode supplies its terminal components; the
development copy of OpenTUI is only used for declarations. Its engine advisory about Node 26 applies
to running OpenTUI directly under Node. No plugin or test launches it that way. Keep runtime code portable ESM.
Use two spaces, LF, meaningful English names, explicit file extensions and focused tests.
When a refactor removes a lint exception, run `npm run lint -- --prune-suppressions` and
restore the final newline in the JSON file. Check that only obsolete exceptions were removed.

1. Branch from the intended commit. Reproduce changed behavior with a failing `node --test` case.
2. Run `npm run check` for public paths, syntax, whitespace, policy, documentation and localization.
   Use `npm run docs:sync` to identify related documents and update them in the same change.
3. Run `npm test` for the isolated suite. The real OpenCode host uses fake providers and ACP peers.
   Inspect skipped cases, especially when OpenCode is absent or local IPC is unavailable.
   The direct ACP write interruption test runs on macOS only. Linux and Windows must reject
   direct writes and still support host editing. Test both Plan tool listings and dispatch.
4. Run `npm run pack:check` to build the local archive, compare all entries and load the extracted server.
   The archive and checksum stay in the ignored `dist` directory.

Keep secrets, personal paths, machine configuration and generated reports out of the repository.
Public commits expose both author and committer names and email addresses. Check both before pushing.
A GitHub `noreply` address protects a personal email address; repository ownership and account activity
can still identify a GitHub user.
Update public options, examples and the compatibility table alongside code. New incompatible versions
need a failing regression and a half-open range in the shared policy. Update the pinned CI archive hashes
in `scripts/workflow/host.mjs` when changing the OpenCode recovery version. Record host download or
verification changes here. Validate `AGYVORA_REQUIRE_HOST=1 npm run pack:check` on a clean tag
checkout without development dependencies, as the release candidate job does.
Keep existing third-party notices and submit only work you
can distribute under the [MIT License](../LICENSE). See the [module map](architecture.md),
[configuration reference](configuration.md) and the checks below.

## Documentation checks

`npm run docs:check` validates links, examples, settings and related changes. `npm run docs:sync`
checks the working tree, `npm run docs:sync -- index` checks only staged changes and
`npm run docs:sync -- range BASE HEAD` checks two full commit IDs. Exit 1 lists missing updates;
exit 2 signals invalid inputs or stale rules. Update translations with the English README, security
notice and configuration reference. Update this guide with automation changes. Review the content
for accuracy: the rules only detect changes to files. Local editor settings and maintainer notes
are excluded from Git. A clean checkout needs only the npm scripts.

## Independent review

Record the candidate commit, scope, redacted test evidence and verdict for each applicable role in the
protected review process. Use separate reviewers or authorized fresh contexts. Provide sanitized evidence
inline; the roles have no tools. Do not use an agent backend with independent tool access.

- `agy-runtime`: runtime behavior, ACP, host compatibility, localization and terminal changes.
- `agy-safety`: permissions, input handling, platform code, processes and automation.
- `agy-release`: tests, documentation, packaging and release controls on every change.
- `agy-workflow`: policy, automation, review integrity and validation changes.

All four are required for a public release. Any missing conclusion, unresolved blocker, unexpected skip
or change to the reviewed SHA requires fresh evidence. Keep reviews independent of the author.

Run `npm run ready -- plan` before edits and `npm run ready -- range BASE HEAD` for an isolated
build and test. For a parentless first commit use `root` as BASE to check the full snapshot, as
CI does. For updates, CI compares the push tips at their merge base. Missing history or unrelated
non-root tips fail closed. Inspect `npm run review -- prepare BASE HEAD` locally. Never forward personal files,
session logs or another reviewer's findings.
Use four distinct models separate from the implementation model, each with a fresh context and
no tools. Keep assignments and reports private. Each report must bind the role, base and head to
the model and context, record isolation, verdict, findings and retest guidance.

Keep the original verdict and findings. Use `pass` with an empty list or `findings` with a nonempty
list. Each finding needs `path`, `impact` and `severity`. P0 (serious loss or exposure) and P1
(reachable core behavior, permission or availability failures) block release. P2 (limited impact or
test gap) requires the owner's reason for deferral. P3 (minor presentation or maintenance) stays
on record without blocking. Missing priorities, unresolved blockers and incomplete reports cannot pass.
Record reasons separately in the evidence packet by role and zero-based finding index, for example
`"deferrals": {"workflow": {"0": "Only affects multi-commit branch creation; this release checks the full root."}}`.
The receipt covers the findings and deferral reasons together. Run
`npm run verify -- BASE HEAD FILE --release` on the private JSON evidence. A successful receipt
binds the commit to the evidence digest; only the owner may authorize it via `AGYVORA_REVIEW_RECEIPT`.

## Managed release

The owner makes the release decision after four independent model reviews. Protect `v*` tags and
restrict the `release` environment to protected version tags. Follow the independent review steps above
to validate private evidence and register its receipt. Only the owner may manually run **Release**
for a protected tag matching the package version and current default branch tip. Pushes run checks only.
The workflow runs the platform matrix, packs the candidate and verifies the immutable artifact's digest
before publication. Never reuse a released tag. For rollback, direct users to the last verified version.

### Optional npm distribution

Confirm the reviewed manifest's repository URL matches the canonical repository.
Confirm public package ownership, enable account protection and configure an
[npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) for that owner, repository,
`release.yml` and the protected `release` environment. Do not store an npm token in this project.
Use GitHub-hosted runners with Node 24 and npm 11.5.1 or newer.

Run `npm publish ./dist/opencode-agyvora-1.0.0.tgz --dry-run --ignore-scripts --access public`
with the candidate version. Inspect all entries before enabling `publish_npm` in Release.
The npm job verifies the original digest and review receipt again, then publishes the same artifact with
provenance. If a first publication requires an authenticated owner, use the already approved GitHub
archive after verifying its digest and four model reports. Never rebuild it from a working copy.
If npm fails after GitHub publication, keep the tag and archive; verify the registry state and
retry only the failed job while authorization remains current. Never reuse a published version.
