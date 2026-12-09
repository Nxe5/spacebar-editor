import type { HarnessAdapter } from "../types";
import { runBuiltinTurn } from "./loop";

/** The default, in-process adapter (spec 55, Phase 1). Everything else (ChatPane's existing
 *  UI/approval surface, tool execution) runs in the same sandbox it always has. */
export const builtinHarnessAdapter: HarnessAdapter = {
  id: "builtin",
  label: "Spacebar (built-in)",
  trustLevel: "sandboxed",
  capabilities: {
    nativeToolCalls: true,
    textFallbackTools: true,
    // The unrelated multi-agent roster feature (src/lib/agent/agentLoop.ts) is not merged into
    // this adapter — it stays a separate, independent loop for Worker/Orchestrator agents.
    multiAgent: false,
    streaming: true,
  },
  runTurn: runBuiltinTurn,
};
