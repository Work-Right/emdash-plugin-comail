import { describe, expect, it, vi } from "vitest";

import { ComailError, createComailDeliver, sendViaComail } from "../src/comail.js";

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
		expect(await failure(sendViaComail(h, CREDS, MSG))).toMatchObject({ code: "REJECTED", retryable: false, message: "suppressed" });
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

	it("network errors and non-JSON error bodies are retryable", async () => {
		const net = http(async () => {
			throw new TypeError("fetch failed");
		});
		expect(await failure(sendViaComail(net, CREDS, MSG))).toMatchObject({ code: "NETWORK", retryable: true });
		const html = http(async () => new Response("<html>gateway</html>", { status: 502 }));
		expect(await failure(sendViaComail(html, CREDS, MSG))).toMatchObject({ code: "BAD_RESPONSE", retryable: true });
	});

	it("a timeout has its own code: delivery is unknown", async () => {
		const slow = http(async () => {
			throw new DOMException("The operation timed out.", "TimeoutError");
		});
		const err = await failure(sendViaComail(slow, CREDS, MSG));
		expect(err).toMatchObject({ code: "TIMEOUT", retryable: true });
		expect(err.message).toMatch(/unknown/i);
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

describe("createComailDeliver (email:deliver hook)", () => {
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
		const deliver = createComailDeliver({ from: "events@example.com", categories: { gathering: "broadcast" } });
		const c = ctx({ apiKey: "k", did: "did:plc:ewvi7nxzyoun6zhxrhs64oiz" }, ok);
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

	it("stops (retryable) when the key or DID isn't set", async () => {
		const deliver = createComailDeliver({ from: "events@example.com" });
		const c = ctx({ apiKey: "k" }, ok);
		expect(await failure(deliver(event("gathering"), c as never))).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
		expect(c.http.fetch).not.toHaveBeenCalled();
	});

	it("stops (retryable) and names the capability when ctx.http is missing", async () => {
		const deliver = createComailDeliver({ from: "events@example.com" });
		const c = { ...ctx({ apiKey: "k", did: "did:plc:ewvi7nxzyoun6zhxrhs64oiz" }, ok), http: undefined };
		const err = await failure(deliver(event("gathering"), c as never));
		expect(err).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
		expect((err as Error).message).toMatch(/network:request/);
	});

	it("stops (retryable) on a malformed DID instead of letting comail refuse each recipient", async () => {
		const deliver = createComailDeliver({ from: "events@example.com" });
		const c = ctx({ apiKey: "k", did: "did:plc:not valid" }, ok);
		expect(await failure(deliver(event("gathering"), c as never))).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
		const upper = ctx({ apiKey: "k", did: "did:plc:EWVI7NXZYOUN6ZHXRHS64OIZ" }, ok);
		expect(await failure(deliver(event("gathering"), upper as never))).toMatchObject({ code: "NOT_CONFIGURED" });
		for (const did of ["did:web:.", "did:web:-", "did:web:example..com", "did:web:example.com.", "did:web:-example.com"]) {
			const bad = ctx({ apiKey: "k", did }, ok);
			expect(await failure(deliver(event("gathering"), bad as never)), did).toMatchObject({ code: "NOT_CONFIGURED" });
			expect(bad.http.fetch).not.toHaveBeenCalled();
		}
		for (const did of [
			"did:web:mail.example.com",
			"did:web:Mail.Example.com",
			"did:web:example.com%3A8443:users:al%40ice",
			"did:web:localhost%3A8080",
		]) {
			const web = ctx({ apiKey: "k", did }, ok);
			await deliver(event("gathering"), web as never);
			expect(web.http.fetch).toHaveBeenCalledTimes(1);
		}
		expect(c.http.fetch).not.toHaveBeenCalled();
	});

	it("refuses cc (comail sends one recipient per call)", async () => {
		const deliver = createComailDeliver({ from: "events@example.com" });
		const c = ctx({ apiKey: "k", did: "did:plc:ewvi7nxzyoun6zhxrhs64oiz" }, ok);
		expect(await failure(deliver(event("x", { cc: ["b@example.com"] }), c as never))).toMatchObject({
			code: "CC_UNSUPPORTED",
			retryable: false,
		});
	});
});
