# emdash-plugin-comail

A [comail.at](https://comail.at) email transport for [EmDash CMS](https://github.com/emdash-cms/emdash). EmDash sends all of its email through one provider: magic links, invites, and every plugin's `ctx.email.send()`. This plugin makes comail that provider.

## Install

Requires EmDash 1.7 or later and Node 22.16 or later.

```sh
pnpm add emdash-plugin-comail
```

```js
// astro.config.mjs
import comail from "emdash-plugin-comail";

export default defineConfig({
	integrations: [
		emdash({
			sandboxed: [comail],
		}),
	],
});
```

`sandboxed` runs the plugin isolated from your site, and needs a [sandbox runner](https://docs.emdashcms.com/deployment/plugin-sandbox/). On Cloudflare that takes the Workers Paid plan. Without a runner, EmDash doesn't load anything in `sandboxed`, so your site couldn't send email. In that case use `plugins: [comail]` instead: the same plugin, running inside your site's own process.

EmDash selects comail automatically when it's the only email provider. Otherwise, pick it under **Settings → Email**.

Capabilities:
- `hooks.email-transport:register`, to provide the `email:deliver` hook;
- `network:request`, for `smtp.atmos.email` only.

## Settings

Fill these in under **Admin → Plugins → comail**. No email goes out until the first three are set.

| Setting | |
|---|---|
| **comail API key** | A secret, encrypted with `EMDASH_ENCRYPTION_KEY`. Sent as `Authorization: Bearer <key>`. |
| **comail account DID** | Your comail account's DID, sent as `X-Atmos-DID`. |
| **From address** | Sender address, on a domain enrolled with comail. comail rejects display names (`Name <addr>`), so enter the address alone. |
| **Categories** | Optional. The comail category for each email **source**, one per line, such as `gathering: broadcast`. The source is the sending plugin's id, or `system` for EmDash's auth mail. Categories are `login-link`, `password-reset`, `mfa-otp`, `verification`, `bulk` and `broadcast`. Unlisted sources are sent as transactional. A line comail can't read stops email from that source only. |

EmDash barely checks these when you save them, so send a test email from **Settings → Email** afterwards. It fails if any line in Categories can't be read. It can't tell you about a source name that doesn't exist.

## Upgrading from 0.1

0.2 replaces the plugin with a sandboxed one. The API key and DID you saved are kept. The From address and categories move from `astro.config.mjs` to the plugin's settings, and you have to enter them again.

**Your site can't send email between deploying 0.2 and saving the From address**, and that includes sign-in links. Before you deploy, make sure an admin is signed in or has a passkey.

1. If you use emdash-plugin-gathering, update it to 0.6.0 or later first: `pnpm add emdash-plugin-gathering@0.6.0`. With an older version, one refused address stops a whole broadcast when comail runs in `sandboxed`.
2. Note the `from` and `categories` values in your `astro.config.mjs`.
3. Update the package. Name the version: `pnpm update` stays on 0.1.

   ```sh
   pnpm add emdash-plugin-comail@0.2.0
   ```

   New EmDash projects make pnpm wait a day before it installs a new release (`minimumReleaseAge` in `pnpm-workspace.yaml`). Until then this command fails with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`, and `@latest` installs the old version without saying so. Wait a day, or add the package to `minimumReleaseAgeExclude`. The same goes for gathering.
4. Change the config:

   ```diff
   -import { comailEmail } from "emdash-plugin-comail";
   +import comail from "emdash-plugin-comail";

    emdash({
   -	plugins: [comailEmail({ from: "events@example.com", categories: { gathering: "broadcast" } })],
   +	plugins: [comail],
    })
   ```

   This keeps comail running where it did before. Use `sandboxed: [comail]` instead if your site has a sandbox runner.
5. Deploy, then enter the From address and categories under **Admin → Plugins → comail**. Write `categories: { gathering: "broadcast" }` as `gathering: broadcast`.
6. Send a test email from **Settings → Email**. It also checks the Categories lines. If it fails, EmDash's admin says only "Failed to send test email"; the reason is in your site's log, such as `Missing: From address`.
7. If a gathering broadcast stopped with `NOT_CONFIGURED` in the meantime, use **Retry** on it.

The package no longer exports `comailEmail`, `createPlugin` or `ComailError`.

## Errors

A failed send throws an error with a `code` and a `retryable` flag. EmDash's sandboxes pass on only an error's message, so both are also at the start of it:

```
[email-error/1 code=INVALID_REQUEST retryable=false] bad address
```

[emdash-plugin-gathering's README](https://github.com/Work-Right/emdash-plugin-gathering#readme) documents the format. You'll see it in EmDash's logs and wherever an error is shown as is. Callers that send in bulk, such as [emdash-plugin-gathering](https://github.com/Work-Right/emdash-plugin-gathering)'s broadcasts, use `retryable` to decide whether to stop:

| `retryable` | When |
|---|---|
| `true`: pause the whole run | Auth (401/403), rate limits (429), comail's `RATE_LIMITED`, `QUEUE_FULL`, `TEMPORARILY_UNAVAILABLE` and `INTERNAL_ERROR`, a sending domain whose DNS is wrong (`DKIM_DNS_MISMATCH`), any 5xx not listed below, any 4xx other than 400/422 (e.g. a moved API), `NETWORK`, `BAD_RESPONSE` (a non-JSON error body at any status, including 400/422: it didn't come from comail), `NOT_CONFIGURED` (a missing or malformed key, DID or From address, or a Categories line it can't read), `TIMEOUT` |
| `false`: this recipient only | `REJECTED` (comail refused the recipient, including a 500 whose body says the recipient is unknown or takes no mail), a 400/422 with a comail error body such as `INVALID_REQUEST` or `INVALID_RECIPIENT_DOMAIN`, `CC_UNSUPPORTED` |

**Delivery unknown.** comail may already have accepted a message whose call timed out after 10 s (`TIMEOUT`). Resuming the run can then send that one message twice. A 2xx whose body can't be read, or that names no recipient, counts as delivered. That avoids duplicates, at the risk of missing a message comail silently dropped. It's logged as a warning.

comail sends one recipient per message, so a message with `cc` is refused.

## Development

```sh
pnpm install
pnpm test          # vitest: unit tests, then the built plugin in EmDash's Cloudflare sandbox
pnpm typecheck     # tsc --noEmit
pnpm build         # emdash-plugin build: src/plugin.ts and emdash-plugin.jsonc to dist/
pnpm run validate  # check the manifest and the registry's bundle rules
pnpm smoke         # pack the tarball and load it in plain Node, as EmDash does
```

## Releasing

1. Bump `version` in `package.json` (the build copies it into the plugin), and move the `CHANGELOG.md` entries under the new version.
2. Merge to `main`, then tag the merge commit: `git tag v0.1.1 && git push origin v0.1.1`.
3. `.github/workflows/release.yml` checks that the tagged commit is on `main` and that the tag matches `package.json`, runs the tests and the smoke test, and packs the tarball. A second job, the only one allowed to publish, publishes that exact tarball to npm with provenance. A prerelease version such as `0.2.0-rc.1` goes out under the `next` tag, so a plain `pnpm add emdash-plugin-comail` never picks it up.

Publishing uses npm trusted publishing, so no npm token is stored in GitHub. One-time setup:
- publish the first version by hand (`npm login`, then `npm publish`; `prepack` builds `dist/`), because trusted publishing is configured on an existing package. Don't push a tag for that hand-published version: the workflow would fail trying to publish it again;
- give the `work--right` npm org's developers team write access, so the package isn't tied to one account: `npm access grant read-write work--right:developers emdash-plugin-comail`;
- on npmjs.com, open the package's **Settings → Trusted publishing**, and add GitHub Actions with these values. They're case-sensitive, and npm doesn't check them until a publish fails:

  | Field | Value |
  |---|---|
  | Organization or user | `Work-Right` |
  | Repository | `emdash-plugin-comail` |
  | Workflow filename | `release.yml` (not `.yaml`, and no path) |
  | Environment name | leave empty |
  | Allowed actions | allow `npm publish`; by default npm allows only `npm stage publish`, which the workflow doesn't use |

  A new trusted publisher expires unless it publishes within 2 days, so add it just before a release. You can't edit one: delete it and add it again. See [npm's docs](https://docs.npmjs.com/trusted-publishers).

The EmDash plugin registry is separate from npm, and comail isn't listed there yet. The listing will belong to the Atmosphere account in `publisher` in `emdash-plugin.jsonc`, [chaosgreml.in](https://bsky.app/profile/chaosgreml.in). `emdash-plugin publish` refuses any other account.

## License

MIT. Ported from buildtreat's `src/lib/server/messaging/email.ts`.
