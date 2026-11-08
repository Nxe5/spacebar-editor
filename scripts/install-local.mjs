#!/usr/bin/env node
/**
 * Build the desktop app from the current working tree and replace the
 * installed copy in /Applications (macOS only).
 *
 *   pnpm install:local                # build, replace, relaunch
 *   pnpm install:local -- --no-launch # build + replace without reopening
 *
 * Uses `tauri build --bundles app` (no DMG packaging — faster) and copies the
 * fresh bundle over the installed one with `ditto`. The replaced copy keeps
 * working with the built-in auto-updater, so the next `pnpm release` still
 * upgrades it in-app.
 */
import { spawnSync, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const APP_NAME = "Spacebar Editor";
const BUNDLE_ID = "dev.spacebar.editor";
const INSTALLED_APP = `/Applications/${APP_NAME}.app`;
const BUILT_APP = resolve(ROOT, "src-tauri/target/release/bundle/macos", `${APP_NAME}.app`);
// Matches the running app binary path, not this repo ("Spacebar-Editor").
const PROCESS_PATTERN = `${APP_NAME}.app/Contents/MacOS`;

const noLaunch = process.argv.slice(2).includes("--no-launch");

function fail(msg) {
  console.error(`install-local: ${msg}`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT, env: PATH_ENV, ...opts });
  if (res.error) fail(res.error.message);
  if (res.status !== 0) fail(`${cmd} ${args.join(" ")} exited with ${res.status}`);
}

function tryShell(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

// tauri's beforeBuildCommand shells out to `pnpm build:skip-tests` and the
// bundler needs `cargo` — make sure pnpm, cargo, and the local .bin shims
// resolve even from a bare shell.
const PATH_ENV = {
  ...process.env,
  PATH: [
    resolve(ROOT, "node_modules/.bin"),
    `${process.env.HOME}/.cargo/bin`,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    process.env.PATH,
  ]
    .filter(Boolean)
    .join(":"),
};

if (process.platform !== "darwin") {
  fail("This script replaces /Applications on macOS. On Linux/Windows, use the release artifacts from GitHub.");
}

console.log("==> Building Spacebar Editor (tauri build --bundles app)…");
console.log("    A fresh Rust build can take several minutes; incremental rebuilds are fast.\n");

const tauriBin = resolve(ROOT, "node_modules/.bin/tauri");
if (!existsSync(tauriBin)) fail("node_modules missing — run `pnpm install` first");
// Local installs don't need updater artifacts (.app.tar.gz + .sig) — skipping
// them also skips the TAURI_SIGNING_PRIVATE_KEY requirement. The installed app
// still auto-updates from GitHub releases; those artifacts are signed by CI.
const localConfig = JSON.stringify({ bundle: { createUpdaterArtifacts: false } });
run(tauriBin, ["build", "--bundles", "app", "--config", localConfig]);

if (!existsSync(BUILT_APP)) fail(`Build finished but ${BUILT_APP} was not found`);

console.log(`\n==> Quitting any running copy of ${APP_NAME}…`);
// `tell application id … to quit` without the `is running` guard would LAUNCH
// the app just to quit it. Guard first, then poll, then pkill as a fallback.
tryShell(
  `osascript -e 'if application id "${BUNDLE_ID}" is running then tell application id "${BUNDLE_ID}" to quit'`
);
for (let i = 0; i < 10; i++) {
  if (!tryShell(`pgrep -f "${PROCESS_PATTERN}"`)) break;
  spawnSync("sleep", ["0.5"]);
}
if (tryShell(`pgrep -f "${PROCESS_PATTERN}"`)) {
  tryShell(`pkill -9 -f "${PROCESS_PATTERN}"`);
}

console.log(`==> Replacing ${INSTALLED_APP}…`);
if (existsSync(INSTALLED_APP)) {
  execSync(`rm -rf ${JSON.stringify(INSTALLED_APP)}`, { stdio: "inherit" });
}
// ditto (not cp -R): preserves symlinks and bundle metadata, and — unlike
// dragging a downloaded DMG — never applies a com.apple.quarantine attribute,
// so Gatekeeper doesn't block the locally built app.
execSync(`ditto ${JSON.stringify(BUILT_APP)} ${JSON.stringify(INSTALLED_APP)}`, { stdio: "inherit" });

const { version } = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
console.log(`\n✔ Installed ${APP_NAME} v${version} (local build, includes working-tree changes)`);

if (noLaunch) {
  console.log("  Skipped relaunch (--no-launch).");
} else {
  console.log(`==> Relaunching ${APP_NAME}…`);
  tryShell(`open ${JSON.stringify(INSTALLED_APP)}`);
}
