import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{ test: { name: "unit", environment: "node", include: ["tests/*.test.ts"] } },
			// The built plugin, inside EmDash's real Cloudflare sandbox (workerd).
			{ plugins: [emdashPluginTest()], test: { name: "sandbox", include: ["tests/sandbox/*.test.ts"] } },
		],
	},
});
