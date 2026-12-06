# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### Fixed
- Release workflow: npm publish permission is limited to a job that installs no dependencies and publishes the already-tested tarball; prereleases go to the `next` tag (#8).
- `pnpm smoke` resolves the package by name through its `exports` map, from an isolated scratch package, so a broken `exports` fails it (#8).

### Changed
- Ship-readiness audit: make comail plugin publishable as a full EmDash plugin (#6)
- Rename npm package to unscoped emdash-plugin-comail (work-right scope unavailable) (#7)
- Published as the unscoped `emdash-plugin-comail`: the `@work-right` npm scope isn't available (#7).

## [0.1.0] - 2026-12-06

### Added
- comail.at `email:deliver` transport for EmDash, with `ComailError { code, retryable }` for bulk senders.
- `comailEmail()` descriptor for `astro.config.mjs`; API key (encrypted) and DID as plugin settings.
- Compiled `dist/` build with type declarations, a package smoke test, and a tag-triggered npm release workflow with provenance (#6).

### Fixed
- A malformed DID setting stops the run (`NOT_CONFIGURED`) instead of failing each recipient.

### Changed
- Audit project-template scaffold setup for emdash-plugin-comail (#2)
