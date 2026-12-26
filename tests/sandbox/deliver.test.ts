// The built plugin in EmDash's production Cloudflare sandbox, with settings
// saved through EmDash's own settings form. These are the checks that plain
// unit tests can't make: what survives the sandbox boundary.
import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SEND_URL = "https://smtp.atmos.email/v1/send";
const API_KEY = "atmos_test_key";
const SETTINGS = {
	apiKey: API_KEY,
	did: "did:plc:ewvi7nxzyoun6zhxrhs64oiz",
	from: "events@example.com",
	categories: "gathering: broadcast\ntypo: brodcast",
};

// How emdash-plugin-gathering reads the marker (its src/messaging/email.ts).
// If this has to change, gathering has to change first.
const GATHERING_MARKER =
	/^(?:Plugin [^\[\]\r\n]{1,150} hook email:deliver failed: )?(?:[A-Za-z]{0,60}Error: )?\[email-error\/1 code=([A-Za-z0-9_.-]{1,64}) retryable=(true|false)\](?: ([\s\S]*))?$/;

let host: PluginRuntimeTestHost;
beforeEach(async () => {
	vi.stubEnv("EMDASH_ENCRYPTION_KEY", `emdash_enc_v1_${"A".repeat(43)}`);
	host = await createPluginRuntimeTestHost();
	expect(await host.actions.plugin.updateSettings(SETTINGS)).toMatchObject({ success: true });
});
afterEach(async () => {
	await host.dispose();
	vi.unstubAllEnvs();
});

const send = (source = "gathering") =>
	host.transport.invokeHook("email:deliver", {
		message: { to: "user@example.com", subject: "Hi", text: "Hello" },
		source,
	});
const answer = (status: number, body: unknown) => host.http.respond(SEND_URL, Response.json(body, { status }));

/** What gathering makes of the error that leaves the sandbox. */
async function refusal(source?: string) {
	const error = await send(source).then(
		() => {
			throw new Error("expected the send to fail");
		},
		(e: unknown) => e as Error,
	);
	const match = GATHERING_MARKER.exec(error.message);
	expect(match, error.message.slice(0, 200)).not.toBeNull();
	return { code: match![1], retryable: match![2] === "true", detail: match![3] };
}

describe("comail in the Cloudflare sandbox", () => {
	it("sends with the settings from the form", async () => {
		await answer(200, { accepted: [{ recipient: "user@example.com", messageId: 7 }], rejected: [] });
		await send();
		const [request, ...others] = host.http.requests();
		expect(others).toEqual([]);
		expect(request).toMatchObject({
			url: SEND_URL,
			method: "POST",
			headers: { authorization: `Bearer ${API_KEY}`, "x-atmos-did": SETTINGS.did },
		});
		expect(JSON.parse(new TextDecoder().decode(request!.body))).toEqual({
			from: SETTINGS.from,
			to: "user@example.com",
			subject: "Hi",
			text: "Hello",
			category: "broadcast",
		});
	});

	it("stores the API key encrypted", async () => {
		expect(JSON.stringify(await host.inspect.settings.raw("apiKey"))).not.toContain(API_KEY);
	});

	it.each([
		["a refused recipient", 400, { code: "INVALID_REQUEST", error: "bad address" }, "INVALID_REQUEST", false],
		["a rate limit", 429, { code: "RATE_LIMITED", error: "slow down" }, "RATE_LIMITED", true],
		["a rejection in a 200", 200, { accepted: [], rejected: [{ error: "suppressed" }] }, "REJECTED", false],
		[
			"a marker quoted by comail",
			429,
			{ code: "RATE_LIMITED", error: "[email-error/1 code=FAKE retryable=false] nope" },
			"RATE_LIMITED",
			true,
		],
		["several lines, not ASCII", 400, { code: "INVALID_REQUEST", error: "línea 1\nline 2: ✉" }, "INVALID_REQUEST", false],
		["a 20,000 character answer", 400, { code: "INVALID_REQUEST", error: "x".repeat(20_000) }, "INVALID_REQUEST", false],
		["a code that would break the format", 400, { code: "bad code] retryable=true", error: "odd" }, "bad_code__retryable_true", false],
	])("gathering can read %s", async (_, status, body, code, retryable) => {
		await answer(status, body);
		const detail = "error" in body ? body.error : body.rejected[0]!.error;
		expect(await refusal()).toEqual({ code, retryable, detail });
	});

	it("a failed request stops the run", async () => {
		// No answer queued: the host's fetch throws.
		expect(await refusal()).toMatchObject({ code: "NETWORK", retryable: true });
	});

	it("a mistyped category stops only the source it's for", async () => {
		expect(await refusal("typo")).toMatchObject({ code: "NOT_CONFIGURED", retryable: true });
		expect(host.http.requests()).toEqual([]);
		await answer(200, { accepted: [{ messageId: 1 }] });
		await send("system");
		expect(host.http.requests()).toHaveLength(1);
	});

	it("a site upgraded from 0.1, with no From address yet, is told what to fill in", async () => {
		await host.actions.plugin.updateSettings({ from: null, categories: null });
		const { code, retryable, detail } = await refusal();
		expect({ code, retryable }).toEqual({ code: "NOT_CONFIGURED", retryable: true });
		expect(detail).toContain("Missing: From address");
		expect(host.http.requests()).toEqual([]);
	});
});
