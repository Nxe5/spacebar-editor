import { get } from "svelte/store";
import type { HarnessAdapter } from "./types";
import { builtinHarnessAdapter } from "./builtin/adapter";
import { settings } from "../stores/settings";

/**
 * Phase 2 (docs/specs/55-pluggable-harness-adapters.md): branches on `settings.harness.active`.
 * Only "builtin" exists so far — external adapters (DeepSeek Harness, OpenClaw) are future work —
 * but the selection now genuinely reads from settings instead of being hardcoded, and falls back
 * to the builtin adapter for any unrecognized/future id so a stale or corrupted settings value
 * can never leave the app with no adapter at all.
 */
export function getActiveHarness(): HarnessAdapter {
  const active = get(settings).harness.active;
  switch (active) {
    case "builtin":
    default:
      return builtinHarnessAdapter;
  }
}
