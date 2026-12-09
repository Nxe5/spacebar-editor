import { strictestToolRule, globalToolRule, type ToolPolicyState, type ToolRule } from "./toolPolicy";
import type { Agent } from "./stores/agents";

export type AgentToolsMergeResult = {
  state: ToolPolicyState;
  /** Tool names whose agent-level rules tried to widen the project's effective policy (ignored). */
  ignoredPolicyWidening: string[];
};

/**
 * Fourth tier of the tool-policy ratchet: global -> project (projectTools.ts) -> agent. An
 * agent's `toolPolicyOverrides` can only tighten what `projectEffective` already allows for the
 * bound project, never widen it — mirrors `mergeProjectToolRules` exactly, one tier up.
 */
export function mergeAgentToolsLayer(
  projectEffective: ToolPolicyState,
  agent: Agent | null
): AgentToolsMergeResult {
  const overrides = agent?.toolPolicyOverrides?.toolRules;
  if (!overrides) {
    return { state: projectEffective, ignoredPolicyWidening: [] };
  }

  const toolRules = { ...projectEffective.toolRules };
  const ignoredPolicyWidening: string[] = [];

  for (const [name, agentRule] of Object.entries(overrides) as Array<[string, ToolRule]>) {
    const base = globalToolRule(projectEffective, name);
    const merged = strictestToolRule(base, agentRule);
    if (merged !== agentRule) {
      ignoredPolicyWidening.push(name);
    }
    toolRules[name] = merged;
  }

  return {
    state: { ...projectEffective, toolRules },
    ignoredPolicyWidening,
  };
}
