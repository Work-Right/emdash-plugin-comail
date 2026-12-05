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

/** Send one message; resolves with comail's message id, throws ComailError. */
export async function sendViaComail(http: HttpLike, creds: ComailCredentials, msg: ComailMessage): Promise<string> {
	let res: Response;
	try {
		res = await http.fetch(SEND_URL, {
			method: "POST",
			// A stalled relay must not hang the caller; a timeout is retryable.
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
		throw new ComailError("NETWORK", String(e), true);
	}

	let body: unknown;
	try {
		body = await res.json();
	} catch {
		throw new ComailError("BAD_RESPONSE", `HTTP ${res.status} with a non-JSON body`, true);
	}

	if (res.ok) {
		const parsed = (body ?? {}) as {
			accepted?: Array<{ messageId?: number | string }>;
			rejected?: Array<{ recipient?: string; error?: string }>;
		};
		const accepted = parsed.accepted?.[0];
		if (accepted?.messageId != null) return String(accepted.messageId);
		const rejected = parsed.rejected?.[0];
		if (rejected) throw new ComailError("REJECTED", rejected.error ?? "Recipient rejected", false);
		throw new ComailError("BAD_RESPONSE", "200 without an accepted recipient", true);
	}

	const err = (body ?? {}) as { error?: unknown; code?: unknown };
	const code = typeof err.code === "string" ? err.code : `HTTP_${res.status}`;
	const message = typeof err.error === "string" ? err.error : `comail returned HTTP ${res.status}`;
	const retryable =
		RETRYABLE_CODES.has(code) || res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500;
	throw new ComailError(code, message, retryable);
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

// did:plc is 24 base32 chars; did:web is a hostname (optionally %3A port, :path).
const DID_RE = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+(%3[aA]\d+)?(:[a-zA-Z0-9._-]+)*)$/;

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
		if (!apiKey || !did || !ctx.http) {
			throw new ComailError("NOT_CONFIGURED", "Set the comail API key and DID in the plugin settings", true);
		}
		// comail answers a malformed DID with 400 INVALID_REQUEST, which reads
		// as a per-recipient refusal; catch it here so a bulk send stops instead
		// of failing every recipient one by one.
		if (!DID_RE.test(did)) {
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
		ctx.log.info("email delivered via comail", { source, messageId });
	};
}
