import type { SandboxedPlugin } from "emdash/plugin";

import { deliver } from "./comail.js";

/**
 * Identity, capabilities and the settings form are in emdash-plugin.jsonc.
 * Only type imports from "emdash" are allowed here: the bundle runs in an
 * isolate that has no access to the package.
 */
const plugin: SandboxedPlugin = {
	hooks: {
		// The send itself times out at 10 s; leave the hook room so that timeout,
		// not the hook's default 5 s, decides (a hook timeout hides the code).
		"email:deliver": { exclusive: true, timeout: 15_000, handler: deliver },
	},
};

export default plugin;
