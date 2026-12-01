/**
 * build.ts — the JavaScript step of `pnpm run build`: both public entries are
 * bundled into `dist/`. `--watch` keeps the same build running for development.
 *
 * The two entries are the extension pi loads (`pi.extensions`) and the module
 * pi-cowboy loads as this package's plugin (`pi-cowboy.plugin`). `outbase: src`
 * keeps each entry at the path `package.json` names, so neither manifest has to
 * point into a directory the source does not have.
 *
 * `packages: "external"` leaves every bare import to Node. Nothing in `src/`
 * imports a package at runtime — `pi-cowboy/plugin` arrives as types only — so
 * the emitted bundle stands alone, which is what a plugin package needs: it
 * shares no module instance with pi-cowboy.
 *
 * Source maps stay external so a stack trace can be read from a local build;
 * `files` in package.json keeps them out of the published tarball. The output is
 * not minified: this is a demonstration package, and a readable trace from a
 * user's session is worth more than the kilobytes.
 *
 * `dist/` is emptied before a one-shot build. `--watch` empties it once and then
 * leaves it alone, so a reload never races a half-removed directory.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build, context, type BuildOptions } from "esbuild";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SRC = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");

const options: BuildOptions = {
  entryPoints: [path.join(SRC, "index.ts"), path.join(SRC, "plugin.ts")],
  outbase: SRC,
  outdir: DIST,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  packages: "external",
  sourcemap: true,
  logLevel: "warning",
};

fs.rmSync(DIST, { recursive: true, force: true });

if (process.argv.includes("--watch")) {
  const buildContext = await context(options);
  await buildContext.watch();
  console.log("watching src/ -> dist/");
} else {
  await build(options);
}
