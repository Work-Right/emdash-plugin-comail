# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

## [0.2.0] - unreleased

Sites on 0.1 have to change their config and re-enter two settings. See [Upgrading from 0.1](README.md#upgrading-from-01).

### Changed
- **Breaking:** comail is now a sandboxed plugin. Import the default export and list it under `sandboxed` or `plugins`; `comailEmail()`, `createPlugin` and `ComailError` are no longer exported (EPC-11).
- **Breaking:** the From address and categories are plugin settings instead of options in `astro.config.mjs`. Mistakes in them show up when an email is sent, not when the site starts (EPC-11).
- Broadcasts from emdash-plugin-gathering need gathering 0.6.0 or later when comail runs in `sandboxed` (EPC-11).

### Added
- Every error message starts with `[email-error/1 code=… retryable=…]`, because EmDash's sandboxes drop the error's `code` and `retryable` (EPC-11).
- Tests that run the built plugin in EmDash's Cloudflare sandbox (EPC-11).

### Fixed
- The 10 s send timeout works in EmDash's sandboxes, which ignore the abort signal (EPC-11).
- One recipient comail refuses with an HTTP 500 no longer stops a broadcast, and a sending domain with wrong DKIM records (`DKIM_DNS_MISMATCH`) now does (EPC-11).
- An API key with a line break in it is refused, instead of being quoted in an error that EmDash logs. An `atmos_…` key pasted into the wrong setting is blanked out of errors too (EPC-11).
- Release workflow: npm publish permission is limited to a job that installs no dependencies and publishes the already-tested tarball; prereleases go to the `next` tag (#8).
- `pnpm smoke` resolves the package by name through its `exports` map, from an isolated scratch package, so a broken `exports` fails it (#8).

## [0.1.0] - 2026-12-06

### Added
- comail.at `email:deliver` transport for EmDash, with `ComailError { code, retryable }` for bulk senders.
- `comailEmail()` descriptor for `astro.config.mjs`; API key (encrypted) and DID as plugin settings.
- Compiled `dist/` build with type declarations, a package smoke test, and a tag-triggered npm release workflow with provenance (#6).

### Fixed
- A malformed DID setting stops the run (`NOT_CONFIGURED`) instead of failing each recipient.

### Changed
- Published as the unscoped `emdash-plugin-comail`: the `@work-right` npm scope isn't available (#7).
- Audit project-template scaffold setup for emdash-plugin-comail (#2)
