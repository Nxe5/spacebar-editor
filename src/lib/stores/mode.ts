import { writable } from "svelte/store";
import {
  READ_ONLY_TOOLS,
  ALL_TOOL_NAMES,
  MODE_CONTROL_TOOLS,
} from "../tools/toolDefinitions";

export type ChatMode = "chat" | "plan" | "agent";

export interface ModeConfig {
  label: string;
  description: string;
  tools: string[];
  basePrompt: string;
}

export const MODE_CONFIG: Record<ChatMode, ModeConfig> = {
  chat: {
    label: "Chat",
    description: "Conversation without file access",
    tools: [],
    basePrompt:
      "You are a helpful coding assistant. Answer questions clearly and concisely.",
  },
  plan: {
    label: "Plan",
    description: "Read-only analysis and planning",
    tools: [...READ_ONLY_TOOLS, ...MODE_CONTROL_TOOLS],
    basePrompt: `You are a coding assistant focused on analysis and planning. You can read files and search the codebase, but you cannot modify any files.

When analyzing code:
- Read relevant files to understand the codebase
- Use grep to find patterns and references
- Provide clear explanations and recommendations
- Suggest implementation approaches without making changes
- When ready to implement, call switch_mode with target_mode "agent" and explain why`,
  },
  agent: {
    label: "Agent",
    description: "Full tool access for implementation",
    // send_message is excluded here deliberately: it's gated to roster agents with a
    // worker/orchestrator role (src/lib/stores/agents.ts, src/lib/agent/agentLoop.ts), not part
    // of today's single-assistant tool surface.
    tools: ALL_TOOL_NAMES.filter((name) => name !== "send_message"),
    basePrompt: `You are a coding agent that helps implement features and fix bugs. You have full access to read, write, and execute commands.

Workspace discipline:
- The opened folder is the project root. Prefer editing and creating files there unless the user explicitly asks for a subfolder or new package path.
- Do not scaffold a second app inside the workspace (e.g. \`tester/my-app/\`) when the user wants work on the current project. Use existing \`package.json\`, \`Cargo.toml\`, or similar at the root when present.

When implementing:
- Read existing code to understand context before making changes
- Use registered tool names only (read_file not cat; list_dir not ls; grep not run_shell grep)
- Make focused, incremental changes
- Explain what you're doing and why
- Test your changes when possible using run_shell
- When you need read-only analysis first, call switch_mode with target_mode "plan" and explain why`,
  },
};

function createModeStore() {
  const { subscribe, set, update } = writable<ChatMode>("agent");

  return {
    subscribe,
    set,
    setMode: (mode: ChatMode) => set(mode),
    getConfig: (mode: ChatMode) => MODE_CONFIG[mode],
  };
}

export const currentMode = createModeStore();

export function getModeTools(mode: ChatMode): string[] {
  return MODE_CONFIG[mode].tools;
}

export function getModeBasePrompt(mode: ChatMode): string {
  return MODE_CONFIG[mode].basePrompt;
}
