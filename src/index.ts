import type { PluginDescriptor, SettingField } from "emdash";
import { definePlugin } from "emdash";

import { CATEGORIES, COMAIL_HOST, type ComailOptions, createComailDeliver } from "./comail.js";

export { ComailError, type ComailOptions, type EmailCategory } from "./comail.js";

export const PLUGIN_ID = "comail";
export const VERSION = "0.1.0";

/**
 * - `hooks.email-transport:register`: provide the exclusive `email:deliver` hook.
 * - `network:request`: POST to smtp.atmos.email, and nowhere else.
 */
const CAPABILITIES = ["hooks.email-transport:register", "network:request"] as const satisfies PluginDescriptor["capabilities"];
const ALLOWED_HOSTS = [COMAIL_HOST];

/** Admin → Plugins → comail. The API key is encrypted with EMDASH_ENCRYPTION_KEY. */
export const SETTINGS_SCHEMA = {
	apiKey: { type: "secret", label: "comail API key", description: "Sent as Authorization: Bearer <key>." },
	did: { type: "string", label: "comail account DID", description: "Sent as X-Atmos-DID, e.g. did:plc:…" },
} satisfies Record<string, SettingField>;

const BARE_ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function validate(options: ComailOptions): void {
	if (!options?.from || !BARE_ADDRESS.test(options.from)) {
		throw new Error(
			'[comail] options.from must be a bare address like "events@example.com". comail rejects display names.',
		);
	}
	for (const [source, category] of Object.entries(options.categories ?? {})) {
		if (!CATEGORIES.includes(category)) {
			throw new Error(`[comail] unknown category ${JSON.stringify(category)} for source ${JSON.stringify(source)}`);
		}
	}
}

/**
 * Register in astro.config.mjs:
 * `emdash({ plugins: [comailEmail({ from: "events@example.com" })] })`,
 * then select comail under Settings → Email if another provider is active.
 */
export function comailEmail(options: ComailOptions): PluginDescriptor<ComailOptions> {
	validate(options);
	return {
		id: PLUGIN_ID,
		version: VERSION,
		entrypoint: "@work-right/emdash-plugin-comail",
		format: "native",
		options,
		capabilities: [...CAPABILITIES],
		allowedHosts: ALLOWED_HOSTS,
		settingsSchema: SETTINGS_SCHEMA,
	};
}

export function createPlugin(options: ComailOptions) {
	validate(options);
	return definePlugin({
		id: PLUGIN_ID,
		version: VERSION,
		capabilities: [...CAPABILITIES],
		allowedHosts: ALLOWED_HOSTS,
		admin: { settingsSchema: SETTINGS_SCHEMA },
		hooks: {
			// The send itself times out at 10 s; leave the hook room so that timeout,
			// not the hook's default 5 s, decides (a hook timeout hides the code).
			"email:deliver": { exclusive: true, timeout: 15_000, handler: createComailDeliver(options) },
		},
	});
}

export default createPlugin;
