# 0002. One sandboxed plugin instead of a native one

- **Status:** Accepted
- **Date:** 2026-12-25
- **Jira:** EPC-11

## Context

EmDash's plugin registry accepts only sandboxed plugins. comail 0.1 was native, so it could only be installed from npm. EmDash's sandboxes also change three things comail relied on:
- they pass on an error's message, but drop its `code` and `retryable`;
- they ignore the abort signal on a request;
- a sandboxed plugin can't take options from `astro.config.mjs`.

## Decision

Replace the native plugin with one sandboxed plugin, 0.2.0, rather than maintain both. The same build also runs in the site's process, under `plugins: []`, for sites without a sandbox runner.

- **Errors:** every message starts with `[email-error/1 code=… retryable=…]`. emdash-plugin-gathering 0.6.0 reads it.
- **Timeout:** `sendViaComail` races the request against its own 10 s timer.
- **Configuration:** the From address and categories are settings, next to the API key and DID. EmDash builds the form from the manifest's `settingsSchema`, so the plugin has no admin code. That form has no table field, so categories are lines of text.
- **Plugin id:** stays `comail`, so npm sites keep their API key and DID.

## Consequences

- Sites on 0.1 have to change their config and re-enter the From address and categories. They can't send email until the From address is saved.
- A bad From address or category is reported on the first send, not at startup.
- The marker is visible wherever EmDash shows the raw error.
- A copy installed from the registry gets a different plugin id from EmDash. Moving from npm to the registry will mean entering every setting again.
