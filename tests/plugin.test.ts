import { describe, expect, it } from "vitest";

import plugin from "../src/plugin.js";
import { SEND_TIMEOUT_MS } from "../src/comail.js";

describe("plugin definition", () => {
	it("registers only an exclusive email:deliver hook that outlasts the send timeout", () => {
		expect(Object.keys(plugin.hooks ?? {})).toEqual(["email:deliver"]);
		expect(plugin.routes).toBeUndefined();
		const hook = plugin.hooks!["email:deliver"] as { exclusive?: boolean; timeout?: number };
		expect(hook.exclusive).toBe(true);
		expect(hook.timeout).toBeGreaterThan(SEND_TIMEOUT_MS);
	});
});
