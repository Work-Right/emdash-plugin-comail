# emdash-plugin-comail

A [comail.at](https://comail.at) email transport for [EmDash CMS](https://github.com/emdash-cms/emdash). EmDash sends all of its email through one provider: magic links, invites, and every plugin's `ctx.email.send()`. This plugin makes comail that provider.

## Install

```js
// astro.config.mjs
import { comailEmail } from "@work-right/emdash-plugin-comail";

export default defineConfig({
	integrations: [
		emdash({
			plugins: [
				comailEmail({
					from: "events@example.com", // bare address on a domain enrolled with comail
					categories: { gathering: "broadcast" }, // optional: comail category per sending plugin
				}),
			],
		}),
	],
});
```

Then fill in **Admin → Plugins → comail**:
- **API key**: a secret, encrypted with `EMDASH_ENCRYPTION_KEY`. It's sent as `Authorization: Bearer <key>`.
- **DID**: your comail account's DID, sent as `X-Atmos-DID`.

EmDash selects comail automatically when it's the only email provider. Otherwise, pick it under **Settings → Email**.

Capabilities:
- `hooks.email-transport:register`, to provide the `email:deliver` hook;
- `network:request`, for `smtp.atmos.email` only.

## Options

| Option | |
|---|---|
| `from` | Sender address. comail rejects display names (`Name <addr>`), so it must be a bare address. It's validated at config time. |
| `categories` | comail category by email **source**: the sending plugin's id, or `"system"` for EmDash's auth mail. Allowed values are `login-link`, `password-reset`, `mfa-otp`, `verification`, `bulk` and `broadcast`. Unlisted sources are sent as transactional. |

## Errors

A failed send throws `ComailError` with `code` and `retryable`. Callers that send in bulk, such as [emdash-plugin-gathering](https://github.com/Work-Right/emdash-plugin-gathering)'s broadcasts, use `retryable` to decide whether to stop:

| `retryable` | When |
|---|---|
| `true`: pause the whole run | Auth (401/403), rate limits (429), comail's `RATE_LIMITED`, `QUEUE_FULL`, `TEMPORARILY_UNAVAILABLE` and `INTERNAL_ERROR`, any 5xx, any 4xx other than 400/422 (e.g. a moved API), `NETWORK`, `BAD_RESPONSE`, `NOT_CONFIGURED` (missing key or DID, or a malformed DID), `TIMEOUT` |
| `false`: this recipient only | `REJECTED` (comail refused the recipient), 400/422 such as `INVALID_REQUEST`, `CC_UNSUPPORTED` |

**Delivery unknown.** comail may already have accepted a message whose call timed out after 10 s (`TIMEOUT`). Resuming the run can then send that one message twice. A 2xx whose body can't be read, or that names no recipient, counts as delivered. That avoids duplicates, at the risk of missing a message comail silently dropped. It's logged as a warning.

comail sends one recipient per message, so a message with `cc` is refused.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
```

## License

MIT. Ported from buildtreat's `src/lib/server/messaging/email.ts`.
