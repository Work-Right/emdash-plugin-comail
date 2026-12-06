import { describe, expect, it } from "vitest";

import pkg from "../package.json" with { type: "json" };
import createPlugin, { comailEmail, PLUGIN_ID, VERSION } from "../src/index.js";

describe("plugin wiring", () => {
	it("describes an email transport for astro.config", () => {
		expect(comailEmail({ from: "events@example.com" })).toMatchObject({
			id: PLUGIN_ID,
			entrypoint: "@work-right/emdash-plugin-comail",
			format: "native",
			options: { from: "events@example.com" },
			capabilities: ["hooks.email-transport:register", "network:request"],
			allowedHosts: ["smtp.atmos.email"],
			settingsSchema: {
				apiKey: expect.objectContaining({ type: "secret" }),
				did: expect.objectContaining({ type: "string" }),
			},
		});
	});

	it("reports the published package's name and version", () => {
		const descriptor = comailEmail({ from: "events@example.com" });
		expect(descriptor.entrypoint).toBe(pkg.name);
		expect(VERSION).toBe(pkg.version);
	});

	it("rejects a display-name or invalid From at config time", () => {
		expect(() => comailEmail({ from: "Events <events@example.com>" })).toThrow(/bare address/);
		expect(() => comailEmail({ from: "nope" })).toThrow(/bare address/);
	});

	it("registers an exclusive email:deliver hook", () => {
		const plugin = createPlugin({ from: "events@example.com" }) as unknown as {
			id: string;
			hooks: Record<string, { exclusive?: boolean; handler: unknown }>;
			admin: { settingsSchema: Record<string, { type: string }> };
		};
		expect(plugin.id).toBe(PLUGIN_ID);
		expect(plugin.hooks["email:deliver"]).toMatchObject({ exclusive: true, timeout: 15_000, handler: expect.any(Function) });
		expect(plugin.admin.settingsSchema.apiKey!.type).toBe("secret");
	});
});
