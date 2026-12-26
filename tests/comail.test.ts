import { afterEach, describe, expect, it, vi } from "vitest";

import { CATEGORIES, categoryFor, ComailError, deliver, SEND_TIMEOUT_MS, sendViaComail } from "../src/comail.js";

const CREDS = { did: "did:plc:test", apiKey: "atmos_secret" };
const MSG = { from: "hello@example.com", to: "user@example.com", subject: "Hi", text: "Hello there" };

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const http = (fn: Fetch) => ({ fetch: vi.fn(fn) });
const json = (status: number, body: unknown) => Response.json(body, { status });

async function failure(p: Promise<unknown>): Promise<ComailError> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(ComailError);
		return e as ComailError;
	}
	throw new Error("expected a ComailError");
}

describe("sendViaComail", () => {
	it("posts with bearer and DID headers and returns the message id", async () => {
		const h = http(async () => json(200, { accepted: [{ recipient: MSG.to, messageId: 448 }], rejected: [] }));
		expect(await sendViaComail(h, CREDS, { ...MSG, html: "<p>Hi</p>", replyTo: "r@example.com", category: "broadcast" })).toBe("448");
		const [url, init] = h.fetch.mock.calls[0]!;
		expect(url).toBe("https://smtp.atmos.email/v1/send");
		expect(init?.method).toBe("POST");
		const headers = init?.headers as Record<string, string>;
		expect(headers["X-Atmos-DID"]).toBe("did:plc:test");
		expect(headers.Authorization).toBe("Bearer atmos_secret");
		expect(JSON.parse(String(init?.body))).toEqual({
			from: "hello@example.com",
			to: "user@example.com",
			subject: "Hi",
			text: "Hello there",
			html: "<p>Hi</p>",
			replyTo: "r@example.com",
			category: "broadcast",
		});
	});

	it("omits optional fields that aren't set", async () => {
		const h = http(async () => json(200, { accepted: [{ messageId: "m" }] }));
		await sendViaComail(h, CREDS, MSG);
		expect(JSON.parse(String(h.fetch.mock.calls[0]![1]?.body))).toEqual(MSG);
	});

	it("a rejected recipient is a per-recipient refusal", async () => {
		const h = http(async () => json(200, { accepted: [], rejected: [{ recipient: MSG.to, error: "suppressed" }] }));
		expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({
			code: "REJECTED",
			retryable: false,
			message: "[email-error/1 code=REJECTED retryable=false] suppressed",
		});
	});

	it("a rejected recipient is still a refusal when its error isn't text", async () => {
		const h = http(async () => json(200, { accepted: [], rejected: [{ recipient: MSG.to, error: { code: 550 } }] }));
		expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ name: "ComailError", code: "REJECTED", retryable: false });
	});

	it("an invalid request is a per-recipient refusal", async () => {
		const h = http(async () => json(400, { error: "bad address", code: "INVALID_REQUEST" }));
		expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ code: "INVALID_REQUEST", retryable: false });
	});

	it("auth, rate limit, queue and server errors stop a run (retryable)", async () => {
		for (const [status, code] of [
			[401, "UNAUTHORIZED"],
			[403, "DOMAIN_MISMATCH"],
			[429, "RATE_LIMITED"],
			[503, "QUEUE_FULL"],
			[503, "TEMPORARILY_UNAVAILABLE"],
			[500, "INTERNAL_ERROR"],
		] as const) {
			const h = http(async () => json(status, { error: "x", code }));
			expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ code, retryable: true });
		}
	});

	// comail's real reply to a send to nobody@example.com (2026-12-26).
	it("a recipient domain that takes no mail is a per-recipient refusal", async () => {
		const h = http(async () =>
			json(422, { error: "SMTP error 556: Recipient domain does not accept mail", code: "INVALID_RECIPIENT_DOMAIN" }),
		);
		expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ code: "INVALID_RECIPIENT_DOMAIN", retryable: false });
	});

	// The next three follow comail's Send API docs; these replies haven't been seen for real.
	it("a 500 that names the refused recipient with a permanent SMTP error is a per-recipient refusal", async () => {
		for (const error of ["SMTP error 550: 5.1.1 User unknown", "SMTP error 550: User unknown", "SMTP error 556: Recipient domain does not accept mail"]) {
			const h = http(async () => json(500, { accepted: null, rejected: [{ recipient: MSG.to, error }] }));
			expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({
				code: "REJECTED",
				retryable: false,
				message: `[email-error/1 code=REJECTED retryable=false] ${error}`,
			});
		}
	});

	it("any other 5xx stops the run, even with a rejected list", async () => {
		const permanent = { recipient: MSG.to, error: "SMTP error 550: 5.1.1 User unknown" };
		const rejected = (error: string) => ({ accepted: null, rejected: [{ recipient: MSG.to, error }] });
		for (const [status, body] of [
			[503, { accepted: null, rejected: [{ recipient: MSG.to, error: "SMTP error 451: temporarily unavailable" }] }],
			[500, { accepted: null, rejected: [{ recipient: MSG.to, error: "SMTP error 451: temporarily unavailable" }] }],
			[500, { accepted: null, rejected: [{ recipient: MSG.to, error: "internal error 550" }] }],
			[500, { accepted: null, rejected: [{ recipient: MSG.to }] }],
			[500, { accepted: null, rejected: [null] }],
			[500, { accepted: null, rejected: [] }],
			[500, { accepted: null, rejected: "SMTP error 550: no such user" }],
			// Permanent, but about the sender: comail's troubleshooting page.
			[500, rejected("SMTP error 535: 5.7.8 Authentication failed")],
			[500, rejected("SMTP error 550: 5.1.0 From domain not enrolled")],
			[500, rejected("SMTP error 550: 5.7.1 Sending blocked by policy")],
			[500, rejected("SMTP error 554: something new")],
			// Not the documented shape for a refusal.
			[503, { accepted: null, rejected: [permanent] }],
			[500, { accepted: [{ recipient: MSG.to, messageId: 1 }], rejected: [permanent] }],
			[500, { error: "SMTP error 550: x", code: "INTERNAL_ERROR", rejected: [permanent] }],
			[500, null],
		] as const) {
			const h = http(async () => json(status, body));
			expect(await failure(sendViaComail(h, CREDS, MSG)), JSON.stringify(body)).toMatchObject({ retryable: true });
		}
	});

	it("a sending-domain or account setup problem stops the run, even as a 400 or 422", async () => {
		for (const [status, code] of [
			[422, "DKIM_DNS_MISMATCH"],
			[400, "AUTH_REQUIRED"],
			[403, "DOMAIN_CONTROL_INVALID"],
			[503, "DOMAIN_CONTROL_UNAVAILABLE"],
		] as const) {
			const h = http(async () => json(status, { error: "x", code }));
			expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ code, retryable: true });
		}
	});

	it("network errors and non-JSON error bodies are retryable", async () => {
		const net = http(async () => {
			throw new TypeError("fetch failed");
		});
		expect(await failure(sendViaComail(net, CREDS, MSG))).toMatchObject({ code: "NETWORK", retryable: true });
		const html = http(async () => new Response("<html>gateway</html>", { status: 502 }));
		expect(await failure(sendViaComail(html, CREDS, MSG))).toMatchObject({ code: "BAD_RESPONSE", retryable: true });
	});

	describe("timeout", () => {
		afterEach(() => vi.useRealTimers());

		it("gives up by itself when the abort signal is ignored, as in EmDash's sandboxes", async () => {
			vi.useFakeTimers();
			const h = http(() => new Promise<Response>(() => {}));
			const pending = failure(sendViaComail(h, CREDS, MSG));
			await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
			expect(h.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const err = await pending;
			expect(err).toMatchObject({ code: "TIMEOUT", retryable: true });
			expect(err.message).toMatch(/unknown/i);
			expect(h.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
		});

		it("is still a TIMEOUT when the signal does cancel the request", async () => {
			vi.useFakeTimers();
			const h = http(
				(_, init) => new Promise((__, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))),
			);
			const pending = failure(sendViaComail(h, CREDS, MSG));
			await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
			expect(await pending).toMatchObject({ code: "TIMEOUT", retryable: true });
		});

		it("a 2xx whose body never ends is delivered; an error status is a bad response", async () => {
			vi.useFakeTimers();
			const stalled = (status: number) => http(async () => new Response(new ReadableStream(), { status }));
			const sent = sendViaComail(stalled(200), CREDS, MSG);
			const failed = failure(sendViaComail(stalled(400), CREDS, MSG));
			await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
			expect(await sent).toBe("unknown");
			expect(await failed).toMatchObject({ code: "BAD_RESPONSE", retryable: true });
		});

		it("leaves no timer behind after a send", async () => {
			vi.useFakeTimers();
			await sendViaComail(http(async () => json(200, { accepted: [{ messageId: 1 }] })), CREDS, MSG);
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	it("a 2xx comail took counts as delivered even when its body is unreadable", async () => {
		expect(await sendViaComail(http(async () => new Response("", { status: 200 })), CREDS, MSG)).toBe("unknown");
		expect(await sendViaComail(http(async () => new Response(null, { status: 204 })), CREDS, MSG)).toBe("unknown");
		expect(await sendViaComail(http(async () => json(200, { accepted: [], rejected: [] })), CREDS, MSG)).toBe("unknown");
	});

	it("unknown 4xx stop the run; only 400 and 422 refuse one recipient", async () => {
		for (const status of [404, 405, 408, 410, 413, 425]) {
			const h = http(async () => json(status, { error: "x", code: "SOMETHING" }));
			expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ retryable: true });
		}
		const unprocessable = http(async () => json(422, { error: "bad to", code: "INVALID_RECIPIENT" }));
		expect(await failure(sendViaComail(unprocessable, CREDS, MSG))).toMatchObject({ code: "INVALID_RECIPIENT", retryable: false });
	});
});

describe("ComailError's marker", () => {
	it("starts every message, with both fields", () => {
		expect(new ComailError("INVALID_REQUEST", "bad address", false).message).toBe(
			"[email-error/1 code=INVALID_REQUEST retryable=false] bad address",
		);
		expect(new ComailError("RATE_LIMITED", "slow down", true).message).toBe("[email-error/1 code=RATE_LIMITED retryable=true] slow down");
	});

	it("keeps the code inside the format, whatever comail sends", () => {
		const marker = (code: string) => new ComailError(code, "x", false).message;
		expect(marker("bad code] retryable=true")).toBe("[email-error/1 code=bad_code__retryable_true retryable=false] x");
		expect(marker("")).toBe("[email-error/1 code=UNKNOWN retryable=false] x");
		expect(marker("A".repeat(80))).toBe(`[email-error/1 code=${"A".repeat(64)} retryable=false] x`);
	});

	it("never quotes a comail API key, e.g. one pasted into the wrong setting", () => {
		const { message } = new ComailError("NOT_CONFIGURED", "The comail DID setting isn't a valid DID: atmos_abc-DEF_123", true);
		expect(message).toBe("[email-error/1 code=NOT_CONFIGURED retryable=true] The comail DID setting isn't a valid DID: [API key]");
	});

	it("has the same code in the field as in the marker", () => {
		expect(new ComailError("bad code]", "x", false).code).toBe("bad_code_");
	});

	it("has a class name callers accept in front of the marker", () => {
		expect(new ComailError("X", "x", true).name).toMatch(/^[A-Za-z]{0,60}Error$/);
	});
});

describe("categoryFor", () => {
	const setting = "gathering: broadcast\r\n\n  system : verification \nother=bulk\ntypo: brodcast\nempty:\nbare\n";

	it("reads one source per line, forgiving spaces and separators", () => {
		expect(categoryFor(setting, "gathering")).toBe("broadcast");
		expect(categoryFor(setting, "system")).toBe("verification");
		expect(categoryFor(setting, "other")).toBe("bulk");
		for (const c of CATEGORIES) expect(categoryFor(`x: ${c}`, "x")).toBe(c);
		expect(categoryFor("@scope/a-plugin: bulk", "@scope/a-plugin")).toBe("bulk");
	});

	it("reads what someone might paste from a 0.1 config", () => {
		for (const pasted of [
			'{ gathering: "broadcast" }',
			'{ gathering: "broadcast", system: "verification" }',
			"{\n\tgathering: 'broadcast',\n}",
			"- gathering: broadcast",
			"Gathering: Broadcast",
		]) {
			expect(categoryFor(pasted, "gathering"), pasted).toBe("broadcast");
			expect(categoryFor(pasted, "admin"), pasted).toBeUndefined();
		}
	});

	it("is unset for a source that isn't listed", () => {
		expect(categoryFor(setting, "gather")).toBeUndefined();
		expect(categoryFor("", "gathering")).toBeUndefined();
		expect(categoryFor("", "admin")).toBeUndefined();
	});

	it("a mistake stops that source only", () => {
		for (const source of ["typo", "empty", "bare"]) {
			expect(() => categoryFor(setting, source), source).toThrow(/code=NOT_CONFIGURED retryable=true.*Can't read this/);
		}
	});

	it("two categories for one source are a mistake; the same line twice isn't", () => {
		const twice = "gathering: bulk\nsystem: verification\ngathering: broadcast";
		expect(() => categoryFor(twice, "gathering")).toThrow(/"gathering: broadcast"/);
		expect(() => categoryFor(twice, "admin")).toThrow(/"gathering: broadcast"/);
		expect(categoryFor(twice, "system")).toBe("verification");
		expect(categoryFor("x: bulk\nx: bulk", "x")).toBe("bulk");
	});

	it("the test email reports every mistake", () => {
		expect(() => categoryFor(setting, "admin")).toThrow(/"typo: brodcast", "empty:", "bare"/);
		expect(() => categoryFor("gathering broadcast now", "admin")).toThrow(/gathering broadcast now/);
		expect(() => categoryFor("???", "admin")).toThrow(/\?\?\?/);
		expect(categoryFor("gathering: broadcast", "admin")).toBeUndefined();
	});
});

describe("deliver (email:deliver hook)", () => {
	const DID = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
	const SETTINGS = { apiKey: "k", did: DID, from: "events@example.com" };
	function ctx(settings: Record<string, string>, fetch: Fetch) {
		return {
			settings: { get: async (k: string) => settings[k] ?? null },
			http: { fetch: vi.fn(fetch) },
			log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
		};
	}
	const event = (source: string, message: Record<string, unknown> = {}) => ({
		source,
		message: { to: "user@example.com", subject: "Hi", text: "Hello", ...message },
	});
	const ok: Fetch = async () => json(200, { accepted: [{ messageId: 1 }] });

	it("sends from the configured address with the source's category", async () => {
		const c = ctx({ ...SETTINGS, from: " events@example.com ", categories: "gathering: broadcast" }, ok);
		await deliver(event("gathering", { html: "<p>Hello</p>" }), c as never);
		expect(JSON.parse(String(c.http.fetch.mock.calls[0]![1]?.body))).toEqual({
			from: "events@example.com",
			to: "user@example.com",
			subject: "Hi",
			text: "Hello",
			html: "<p>Hello</p>",
			category: "broadcast",
		});
		await deliver(event("system"), c as never);
		expect(JSON.parse(String(c.http.fetch.mock.calls[1]![1]?.body))).not.toHaveProperty("category");
	});

	it("stops (retryable) and names what's missing when a required setting isn't set", async () => {
		for (const [key, label] of [["apiKey", "API key"], ["did", "account DID"], ["from", "From address"]] as const) {
			const c = ctx({ ...SETTINGS, [key]: " " }, ok);
			const err = await failure(deliver(event("gathering"), c as never));
			expect(err).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
			expect(err.message).toContain(`Missing: ${label}`);
			expect(c.http.fetch).not.toHaveBeenCalled();
		}
	});

	it("stops (retryable) and names the capability when ctx.http is missing", async () => {
		const c = { ...ctx(SETTINGS, ok), http: undefined };
		const err = await failure(deliver(event("gathering"), c as never));
		expect(err).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
		expect(err.message).toMatch(/network:request/);
	});

	it("stops (retryable) on a From that isn't a bare address", async () => {
		for (const from of [
			"Events <events@example.com>",
			"nope",
			"a@b",
			"a@example.com, b@example.com",
			"events@example.com,",
			"events@example.com.",
			"mailto:events@example.com",
			"(events)@example.com",
			"events@-example.com",
		]) {
			const c = ctx({ ...SETTINGS, from }, ok);
			expect(await failure(deliver(event("gathering"), c as never)), from).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
			expect(c.http.fetch).not.toHaveBeenCalled();
		}
	});

	it("accepts ordinary From addresses", async () => {
		for (const from of ["events@example.com", "a.b+tag@mail.example.co.uk", "o'neil@example.com", "x@xn--bcher-kva.example", "x@bücher.example"]) {
			const c = ctx({ ...SETTINGS, from }, ok);
			await deliver(event("gathering"), c as never);
			expect(c.http.fetch, from).toHaveBeenCalledTimes(1);
		}
	});

	it("never puts the API key in an error", async () => {
		const broken = ctx({ ...SETTINGS, apiKey: "atmos_first\nsecond" }, ok);
		const refused = await failure(deliver(event("gathering"), broken as never));
		expect(refused).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
		expect(refused.message).not.toMatch(/atmos_first|second/);
		expect(broken.http.fetch).not.toHaveBeenCalled();

		const quoting = ctx({ ...SETTINGS, apiKey: "atmos_secret" }, async () => {
			throw new TypeError('"Bearer atmos_secret" is an invalid header value');
		});
		const failed = await failure(deliver(event("gathering"), quoting as never));
		expect(failed).toMatchObject({ code: "NETWORK", retryable: true });
		expect(failed.message).not.toContain("atmos_secret");
	});

	it("stops (retryable) on a malformed DID instead of letting comail refuse each recipient", async () => {
		for (const did of [
			"did:plc:not valid",
			"did:plc:EWVI7NXZYOUN6ZHXRHS64OIZ",
			"did:web:.",
			"did:web:-",
			"did:web:example..com",
			"did:web:example.com.",
			"did:web:-example.com",
		]) {
			const bad = ctx({ ...SETTINGS, did }, ok);
			expect(await failure(deliver(event("gathering"), bad as never)), did).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
			expect(bad.http.fetch).not.toHaveBeenCalled();
		}
		for (const did of [
			"did:web:mail.example.com",
			"did:web:Mail.Example.com",
			"did:web:example.com%3A8443:users:al%40ice",
			"did:web:localhost%3A8080",
		]) {
			const web = ctx({ ...SETTINGS, did }, ok);
			await deliver(event("gathering"), web as never);
			expect(web.http.fetch).toHaveBeenCalledTimes(1);
		}
	});

	it("refuses cc (comail sends one recipient per call)", async () => {
		const c = ctx(SETTINGS, ok);
		expect(await failure(deliver(event("x", { cc: ["b@example.com"] }), c as never))).toMatchObject({
			code: "CC_UNSUPPORTED",
			retryable: false,
		});
	});
});
