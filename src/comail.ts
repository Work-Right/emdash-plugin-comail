import type { EmailDeliverEvent, PluginContext } from "emdash/plugin";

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
 * of this one recipient (rejected, invalid address).
 *
 * Callers such as emdash-plugin-gathering need both values, but EmDash's
 * sandboxes pass on only an error's message. So the message always starts
 * with a marker they can read back:
 * `[email-error/1 code=INVALID_REQUEST retryable=false] bad address`.
 * The format is shared with gathering's README; changing it breaks callers.
 * `code` and `retryable` still survive when the plugin runs in-process.
 *
 * `name` must be letters only and end in "Error": Cloudflare's sandbox can
 * put it in front of the message, and callers accept nothing else there.
 */
export class ComailError extends Error {
	override readonly name = "ComailError";
	readonly code: string;
	readonly retryable: boolean;
	constructor(code: string, message: string, retryable: boolean) {
		// comail picks some of these codes, so keep them inside the format.
		const safeCode = code.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "UNKNOWN";
		// EmDash logs these, and some quote a setting: a key pasted into the
		// wrong field must not end up there.
		const safeMessage = message.replace(/atmos_[\w-]+/gi, "[API key]");
		super(`[email-error/1 code=${safeCode} retryable=${retryable}] ${safeMessage}`);
		this.code = safeCode;
		this.retryable = retryable;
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

/**
 * comail codes that stop a run even on a 400 or 422: trouble at comail, or
 * with the account or sending domain, that would fail every recipient.
 */
const STOP_CODES = new Set([
	"RATE_LIMITED",
	"QUEUE_FULL",
	"TEMPORARILY_UNAVAILABLE",
	"INTERNAL_ERROR",
	"AUTH_REQUIRED",
	"DKIM_DNS_MISMATCH",
]);

/**
 * Permanent SMTP errors that are about the recipient: no such user, or a
 * domain that takes no mail. Others (535, 550 5.1.0, 550 5.7.1) mean comail
 * won't send for this account or domain at all.
 */
const RECIPIENT_REFUSED = /^SMTP error (?:556\b|5\d\d\b.*(?:\b5\.1\.(?:1|10)\b|\buser unknown\b))/i;

/**
 * The recipient's error, if this is comail refusing the one recipient for
 * good. Its docs answer that with a 500, no top-level code, and
 * `{ accepted: null, rejected: [{ error: "SMTP error 550: …" }] }`. Anything
 * less clear counts as an outage, so a run stops instead of failing everyone.
 */
function permanentRefusal(status: number, body: unknown): string | null {
	const b = (body ?? {}) as { accepted?: unknown[] | null; rejected?: unknown; code?: unknown };
	if (status !== 500 || b.code != null || b.accepted?.length || !Array.isArray(b.rejected)) return null;
	const error = (b.rejected[0] as { error?: unknown } | null | undefined)?.error;
	return typeof error === "string" && RECIPIENT_REFUSED.test(error) ? error : null;
}

/** Returned when comail took the message (2xx) but its body named no id. */
export const UNKNOWN_MESSAGE_ID = "unknown";

/** How long to wait for comail. Below the hook's own timeout, which would hide the code. */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * Send one message; resolves with comail's message id, throws ComailError.
 *
 * Classification, read as "should a bulk send stop here?":
 * - 2xx: delivered. A body that can't be read, or names no recipient,
 *   still counts: comail took the request, and calling it a failure would
 *   make a resumed broadcast send the mail twice. Only an explicit
 *   `rejected` entry is a refusal.
 * - 400 / 422: this message or recipient is refused (`retryable: false`),
 *   unless the code is one of STOP_CODES.
 * - 500 whose body names the recipient with a permanent SMTP error: also a
 *   refusal of this recipient.
 * - Any other status (401/403 auth, 404/405/410 a moved API, 408/425/429,
 *   5xx): stop the run (`retryable: true`).
 * - Network error: retryable. A timeout is `TIMEOUT`: also retryable, but
 *   comail may have accepted the mail, so resuming can send it twice.
 */
export async function sendViaComail(http: HttpLike, creds: ComailCredentials, msg: ComailMessage): Promise<string> {
	// EmDash's sandboxes drop the abort signal, so the deadline is a race here.
	// The signal is still passed: in-process, it cancels the request.
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new ComailError("TIMEOUT", `comail didn't answer within ${SEND_TIMEOUT_MS / 1000} s; delivery is unknown`, true));
			abort.abort();
		}, SEND_TIMEOUT_MS);
	});
	try {
		return await exchange(http, creds, msg, deadline, abort.signal);
	} finally {
		clearTimeout(timer);
	}
}

async function exchange(
	http: HttpLike,
	creds: ComailCredentials,
	msg: ComailMessage,
	deadline: Promise<never>,
	signal: AbortSignal,
): Promise<string> {
	let res: Response;
	try {
		res = await Promise.race([
			http.fetch(SEND_URL, {
				method: "POST",
				signal,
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
			}),
			deadline,
		]);
	} catch (e) {
		if (e instanceof ComailError) throw e;
		// The text can end up in logs, and some runtimes quote a bad header value.
		throw new ComailError("NETWORK", String(e).replaceAll(creds.apiKey, "[API key]"), true);
	}

	// The status is known from here on, so a body that stalls past the
	// deadline is handled like one that can't be read.
	let body: unknown = null;
	let parsed = true;
	try {
		body = await Promise.race([res.json(), deadline]);
	} catch {
		parsed = false;
	}

	if (res.ok) {
		const ok = (body ?? {}) as {
			accepted?: Array<{ messageId?: number | string }>;
			rejected?: Array<{ recipient?: string; error?: unknown }>;
		};
		const accepted = ok.accepted?.[0];
		if (accepted?.messageId != null) return String(accepted.messageId);
		const rejected = ok.rejected?.[0];
		if (rejected) throw new ComailError("REJECTED", typeof rejected.error === "string" ? rejected.error : "Recipient rejected", false);
		return UNKNOWN_MESSAGE_ID;
	}

	if (!parsed) throw new ComailError("BAD_RESPONSE", `HTTP ${res.status} with a non-JSON body`, true);
	const refusal = permanentRefusal(res.status, body);
	if (refusal) throw new ComailError("REJECTED", refusal, false);
	const err = (body ?? {}) as { error?: unknown; code?: unknown };
	const code = typeof err.code === "string" ? err.code : `HTTP_${res.status}`;
	const message = typeof err.error === "string" ? err.error : `comail returned HTTP ${res.status}`;
	const perMessage = (res.status === 400 || res.status === 422) && !STOP_CODES.has(code);
	throw new ComailError(code, message, !perMessage);
}

/**
 * The From setting must be a plain address: comail refuses `Name <addr>`.
 * Strict about stray punctuation (`a@example.com,`, `mailto:a@example.com`),
 * because comail would refuse every recipient over it, one by one.
 */
const DOMAIN_LABEL = "[\\p{L}\\p{M}\\p{N}](?:[\\p{L}\\p{M}\\p{N}-]*[\\p{L}\\p{M}\\p{N}])?";
const BARE_ADDRESS = new RegExp(`^[\\p{L}\\p{M}\\p{N}.!#$%&'*+/=?^_\`{|}~-]+@${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})+$`, "u");

/** A key with a line break or a non-ASCII character can't be sent in a header. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/** The source EmDash gives the test email from Settings → Email. */
const TEST_EMAIL_SOURCE = "admin";

/**
 * Read the "Categories" setting: one `source: category` per line, where the
 * source is the sending plugin's id or "system" for EmDash's own mail.
 * Quotes, braces, list dashes, commas and capitals are forgiven, so an
 * object copied from a 0.1 config works. Whatever still can't be read is
 * returned in `invalid`.
 */
export function parseCategories(setting: string): { categories: Map<string, EmailCategory>; invalid: Array<{ source?: string; entry: string }> } {
	const categories = new Map<string, EmailCategory>();
	const invalid: Array<{ source?: string; entry: string }> = [];
	for (const raw of setting.split(/[\n,]/)) {
		const entry = raw.trim();
		if (!/[^\s{}]/.test(entry)) continue;
		const [source, value, ...rest] = entry.toLowerCase().match(/[a-z0-9@][a-z0-9_@/.-]*/g) ?? [];
		const category = CATEGORIES.find((c) => c === value);
		// Two different categories for one source: neither is safe to pick.
		const conflict = source !== undefined && (categories.get(source) ?? category) !== category;
		if (source && category && rest.length === 0 && !conflict) categories.set(source, category);
		else invalid.push({ ...(source ? { source } : {}), entry });
	}
	return { categories, invalid };
}

/**
 * The category for one email source; undefined if it isn't listed. A mistake
 * in a source's own line stops that source's mail, rather than sending a
 * broadcast as transactional, and leaves other sources working. The test
 * email fails on any mistake, so an admin finds out before the mail does.
 */
export function categoryFor(setting: string, source: string): EmailCategory | undefined {
	const { categories, invalid } = parseCategories(setting);
	const wrong = invalid.filter((i) => source === TEST_EMAIL_SOURCE || i.source === source.toLowerCase());
	if (wrong.length > 0) {
		throw new ComailError(
			"NOT_CONFIGURED",
			`Can't read this in the comail Categories setting: ${wrong.map((i) => JSON.stringify(i.entry)).join(", ")}. ` +
				`Write one "source: category" per line. Categories: ${CATEGORIES.join(", ")}`,
			true,
		);
	}
	return categories.get(source.toLowerCase());
}

// did:plc is 24 lowercase base32 chars. did:web is a hostname (any case;
// dot-separated labels that neither start nor end with "-"), an optional
// %3A-encoded port, then :-separated path parts that may hold %XX escapes.
const DID_PLC = /^did:plc:[a-z2-7]{24}$/;
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const DID_WEB = new RegExp(`^did:web:${HOST_LABEL}(?:\\.${HOST_LABEL})*(%3a\\d+)?(:([a-z0-9._~-]|%[0-9a-f]{2})+)*$`, "i");
const isDid = (did: string) => DID_PLC.test(did) || DID_WEB.test(did);

type DeliverCtx = Pick<PluginContext, "settings" | "http" | "log">;

/** The `email:deliver` handler. */
export async function deliver(event: EmailDeliverEvent, ctx: DeliverCtx): Promise<void> {
	const { message, source } = event;
	if (message.cc?.length) {
		throw new ComailError("CC_UNSUPPORTED", "comail sends to one recipient per message; cc is not supported", false);
	}
	if (!ctx.http) {
		throw new ComailError(
			"NOT_CONFIGURED",
			"comail has no network access: grant the plugin the network:request capability",
			true,
		);
	}
	const setting = async (key: string) => (await ctx.settings.get<string>(key))?.trim();
	const [apiKey, did, from, categories] = await Promise.all([
		setting("apiKey"),
		setting("did"),
		setting("from"),
		setting("categories"),
	]);
	const missing = [!apiKey && "API key", !did && "account DID", !from && "From address"].filter(Boolean);
	if (!apiKey || !did || !from) {
		throw new ComailError("NOT_CONFIGURED", `Fill in the comail plugin settings. Missing: ${missing.join(", ")}`, true);
	}
	if (!HEADER_SAFE.test(apiKey)) {
		throw new ComailError("NOT_CONFIGURED", "The comail API key has a line break, space or other character a key can't contain. Paste it again", true);
	}
	// comail answers a malformed DID or From with 400 INVALID_REQUEST, which
	// reads as a per-recipient refusal; catch both here so a bulk send stops
	// instead of failing every recipient one by one.
	if (!isDid(did)) {
		throw new ComailError("NOT_CONFIGURED", `The comail DID setting isn't a valid DID: ${did}`, true);
	}
	if (!BARE_ADDRESS.test(from)) {
		throw new ComailError(
			"NOT_CONFIGURED",
			`The comail From setting must be an address alone, like events@example.com, without a display name: ${from}`,
			true,
		);
	}
	const category = categoryFor(categories ?? "", source);
	const messageId = await sendViaComail(ctx.http, { apiKey, did }, {
		from,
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
}
