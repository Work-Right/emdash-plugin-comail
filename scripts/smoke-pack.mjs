// Packs the plugin exactly as npm would publish it, installs the tarball
// into a scratch node_modules, and loads it the way EmDash does: plain Node
// ESM, by package name, calling `createPlugin` (the native-format contract).
// Run with `pnpm smoke`; CI runs it on every PR.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Under the repo's node_modules, so the peer (emdash) resolves from it, and a
// run killed before the cleanup leaves nothing git can see.
mkdirSync(join(root, "node_modules"), { recursive: true });
const scratch = mkdtempSync(join(root, "node_modules", ".smoke-"));

function fail(msg) {
	console.error(`smoke: ${msg}`);
	process.exitCode = 1;
}

try {
	const out = execFileSync("pnpm", ["pack", "--pack-destination", scratch, "--json"], { cwd: root, encoding: "utf8" });
	const { filename, files } = JSON.parse(out);
	const paths = files.map((f) => f.path);

	for (const required of ["package.json", "README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "dist/comail.js"]) {
		if (!paths.includes(required)) fail(`tarball is missing ${required}`);
	}
	for (const p of paths) {
		if (p.startsWith("tests/") || p.startsWith(".") || p.includes(".test.")) fail(`tarball should not contain ${p}`);
	}

	const dest = join(scratch, "node_modules", ...pkg.name.split("/"));
	mkdirSync(dest, { recursive: true });
	execFileSync("tar", ["-xzf", filename, "-C", dest, "--strip-components=1"]);

	// Import by package name from a module inside the scratch dir, so Node
	// resolves through the installed package's "exports" like a site would.
	// The scratch package.json matters: without it the probe sits in the
	// repo's package scope, and Node's self-reference would load the repo's
	// own dist/ instead of the tarball.
	writeFileSync(join(scratch, "package.json"), `${JSON.stringify({ name: "smoke-site", private: true, type: "module" })}\n`);
	const probe = join(scratch, "probe.mjs");
	writeFileSync(
		probe,
		`export const resolved = import.meta.resolve(${JSON.stringify(pkg.name)});\n` +
			`export const mod = await import(${JSON.stringify(pkg.name)});\n`,
	);
	const { resolved, mod } = await import(pathToFileURL(probe).href);
	if (!fileURLToPath(resolved).startsWith(dest)) fail("the package resolved outside the installed tarball");

	if (typeof mod.createPlugin !== "function") fail("createPlugin is not exported");
	if (typeof mod.comailEmail !== "function") fail("comailEmail is not exported");
	if (mod.VERSION !== pkg.version) fail(`VERSION ${mod.VERSION} != package.json ${pkg.version}`);

	const descriptor = mod.comailEmail({ from: "events@example.com" });
	if (descriptor.entrypoint !== pkg.name) fail(`descriptor entrypoint ${descriptor.entrypoint} != ${pkg.name}`);
	if (descriptor.format !== "native") fail(`descriptor format is ${descriptor.format}`);

	const plugin = mod.createPlugin(descriptor.options);
	if (plugin.id !== descriptor.id) fail(`plugin id ${plugin.id} != descriptor id ${descriptor.id}`);
	if (plugin.version !== pkg.version) fail(`plugin version ${plugin.version} != ${pkg.version}`);
	if (typeof plugin.hooks?.["email:deliver"]?.handler !== "function") fail("email:deliver hook is missing");

	if (!process.exitCode) console.log(`smoke: ${filename.split("/").pop()} OK (${paths.length} files)`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
