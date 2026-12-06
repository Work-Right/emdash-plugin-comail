import type { EmailDeliverEvent, PluginContext } from "emdash";

/**
 * comail.at's HTTP Send API (cooperative email for the atproto network).
 * One recipient per call. Ported from buildtreat's messaging/email.ts.
 */

export const COMAIL_HOST = "smtp.atmos.email";
export const SEND_URL = `https://${COMAIL_HOST}/v1/send`;

/** comail's routing hint. Unset means transactional. */
export type EmailCategory = "login-link" | "password-reset" | "mfa-otp" | "verification" | "bulk" | "broadcast";

export const CATEGORIES: readonly EmailCategory[] = [
	"login-link",
	"password-reset",
	"mfa-otp",
	"verification",
	"bulk",
	"broadcast",
];

/**
 * A failed send. `retryable: true` means "the whole run should pause":
 * rate limits, outages, and also auth or configuration problems, which no
 * other recipient would get past either. `retryable: false` is a refusal
 * of this one recipient (rejected, invalid address). Callers such as
 * emdash-plugin-gathering read these two fields off the thrown error.
 */
export class ComailError extends Error {
	override readonly name = "ComailError";
	constructor(
		readonly code: string,
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
	}
}

export interface ComailCredentials {
	did: string;
	apiKey: string;
}

export interface ComailMessage {
	/** Bare address: comail rejects `Name <addr>` and reserves the From header. */
	from: string;
	to: string;
	subject: string;
	text: string;
	html?: string;
	replyTo?: string;
	category?: EmailCategory;
}

export interface HttpLike {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

const RETRYABLE_CODES = new Set(["RATE_LIMITED", "QUEUE_FULL", "TEMPORARILY_UNAVAILABLE", "INTERNAL_ERROR"]);

/** Returned when comail took the message (2xx) but its body named no id. */
export const UNKNOWN_MESSAGE_ID = "unknown";

function isTimeout(e: unknown): boolean {
	return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

/**
 * Send one message; resolves with comail's message id, throws ComailError.
 *
 * Classification, read as "should a bulk send stop here?":
 * - 2xx: delivered. A body that can't be read, or names no recipient,
 *   still counts: comail took the request, and calling it a failure would
 *   make a resumed broadcast send the mail twice. Only an explicit
 *   `rejected` entry is a refusal.
 * - 400 / 422: this message or recipient is refused (`retryable: false`),
 *   unless the code is one of comail's transient ones.
 * - Any other status (401/403 auth, 404/405/410 a moved API, 408/425/429,
 *   5xx): stop the run (`retryable: true`).
 * - Network error: retryable. A timeout is `TIMEOUT`: also retryable, but
 *   comail may have accepted the mail, so resuming can send it twice.
 */
export async function sendViaComail(http: HttpLike, creds: ComailCredentials, msg: ComailMessage): Promise<string> {
	let res: Response;
	try {
		res = await http.fetch(SEND_URL, {
			method: "POST",
			signal: AbortSignal.timeout(10_000),
			headers: {
				"Content-Type": "application/json",
				"X-Atmos-DID": creds.did,
				Authorization: `Bearer ${creds.apiKey}`,
			},
			body: JSON.stringify({
				from: msg.from,
				to: msg.to,
				subject: msg.subject,
				text: msg.text,
				...(msg.html ? { html: msg.html } : {}),
				...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
				...(msg.category ? { category: msg.category } : {}),
			}),
		});
	} catch (e) {
		if (isTimeout(e)) {
			throw new ComailError("TIMEOUT", "comail didn't answer within 10 s; delivery is unknown", true);
		}
		throw new ComailError("NETWORK", String(e), true);
	}

	let body: unknown = null;
	let parsed = true;
	try {
		body = await res.json();
	} catch {
		parsed = false;
	}

	if (res.ok) {
		const ok = (body ?? {}) as {
			accepted?: Array<{ messageId?: number | string }>;
			rejected?: Array<{ recipient?: string; error?: string }>;
		};
		const accepted = ok.accepted?.[0];
		if (accepted?.messageId != null) return String(accepted.messageId);
		const rejected = ok.rejected?.[0];
		if (rejected) throw new ComailError("REJECTED", rejected.error ?? "Recipient rejected", false);
		return UNKNOWN_MESSAGE_ID;
	}

	if (!parsed) throw new ComailError("BAD_RESPONSE", `HTTP ${res.status} with a non-JSON body`, true);
	const err = (body ?? {}) as { error?: unknown; code?: unknown };
	const code = typeof err.code === "string" ? err.code : `HTTP_${res.status}`;
	const message = typeof err.error === "string" ? err.error : `comail returned HTTP ${res.status}`;
	const perMessage = (res.status === 400 || res.status === 422) && !RETRYABLE_CODES.has(code);
	throw new ComailError(code, message, !perMessage);
}

export interface ComailOptions {
	/** Sender address. Must be a bare address on a domain enrolled with comail. */
	from: string;
	/**
	 * comail category per EmDash email source (the sending plugin's id, or
	 * "system" for auth mail), e.g. `{ gathering: "broadcast" }`.
	 */
	categories?: Record<string, EmailCategory>;
}

// did:plc is 24 lowercase base32 chars. did:web is a hostname (any case;
// dot-separated labels that neither start nor end with "-"), an optional
// %3A-encoded port, then :-separated path parts that may hold %XX escapes.
const DID_PLC = /^did:plc:[a-z2-7]{24}$/;
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const DID_WEB = new RegExp(`^did:web:${HOST_LABEL}(?:\\.${HOST_LABEL})*(%3a\\d+)?(:([a-z0-9._~-]|%[0-9a-f]{2})+)*$`, "i");
const isDid = (did: string) => DID_PLC.test(did) || DID_WEB.test(did);

type DeliverCtx = Pick<PluginContext, "settings" | "http" | "log">;

/** The `email:deliver` handler. Exported for tests; use `comailEmail()`. */
export function createComailDeliver(options: ComailOptions) {
	return async (event: EmailDeliverEvent, ctx: DeliverCtx): Promise<void> => {
		const { message, source } = event;
		if (message.cc?.length) {
			throw new ComailError("CC_UNSUPPORTED", "comail sends to one recipient per message; cc is not supported", false);
		}
		const apiKey = (await ctx.settings.get<string>("apiKey"))?.trim();
		const did = (await ctx.settings.get<string>("did"))?.trim();
		if (!ctx.http) {
			throw new ComailError(
				"NOT_CONFIGURED",
				"comail has no network access: grant the plugin the network:request capability",
				true,
			);
		}
		if (!apiKey || !did) {
			throw new ComailError("NOT_CONFIGURED", "Set the comail API key and DID in the plugin settings", true);
		}
		// comail answers a malformed DID with 400 INVALID_REQUEST, which reads
		// as a per-recipient refusal; catch it here so a bulk send stops instead
		// of failing every recipient one by one.
		if (!isDid(did)) {
			throw new ComailError("NOT_CONFIGURED", `The comail DID setting isn't a valid DID: ${did}`, true);
		}
		const category = options.categories?.[source];
		const messageId = await sendViaComail(ctx.http, { apiKey, did }, {
			from: options.from,
			to: message.to,
			subject: message.subject,
			text: message.text,
			...(message.html ? { html: message.html } : {}),
			...(message.replyTo ? { replyTo: message.replyTo } : {}),
			...(category ? { category } : {}),
		});
		if (messageId === UNKNOWN_MESSAGE_ID) {
			ctx.log.warn("comail accepted the email but returned no message id", { source });
		} else {
			ctx.log.info("email delivered via comail", { source, messageId });
		}
	};
}
