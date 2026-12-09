import { writable, get } from "svelte/store";
import { readAgentsRegistry, writeAgentsRegistry } from "../ipc";
import type { ToolPolicyState } from "../toolPolicy";
import type { ChatBackend } from "./settings";

export type AgentRole = "standalone" | "worker" | "orchestrator";

export interface Agent {
  id: string;
  name: string;
  description: string;
  role: AgentRole;
  /** Provider/backend this agent talks to. Unset = follow the global chat backend (today's Standalone behavior). */
  provider?: ChatBackend;
  /** Model id within `provider`. Unset = follow the global selected model. */
  model: string;
  systemPromptId?: string;
  skillIds?: string[];
  /** Per-agent tool policy tightening, merged on top of the project's effective policy (never widens it). */
  toolPolicyOverrides?: Partial<ToolPolicyState>;
  /** Absolute workspace path this agent is bound to. Unset = unbound/global (e.g. an Orchestrator spanning repos). */
  repoBinding?: string;
  /** Whether this agent may send unprompted ("proactive") messages, subject to the global mute toggle too. */
  allowProactivePings: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentsState {
  entries: Agent[];
  initialized: boolean;
}

const AGENTS_STORAGE_KEY = "sidebar.agents.v1";
const DEFAULT_AGENT_ID = "standalone-default";

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "agent"
  );
}

function defaultAgent(): Agent {
  const now = Date.now();
  return {
    id: DEFAULT_AGENT_ID,
    name: "Assistant",
    description: "The default standalone assistant.",
    role: "standalone",
    model: "",
    allowProactivePings: false,
    createdAt: now,
    updatedAt: now,
  };
}

function normalizeAgent(raw: Partial<Agent>): Agent {
  const fallback = defaultAgent();
  return {
    id: raw.id ?? fallback.id,
    name: raw.name ?? fallback.name,
    description: raw.description ?? "",
    role: raw.role === "worker" || raw.role === "orchestrator" ? raw.role : "standalone",
    provider: raw.provider,
    model: raw.model ?? "",
    systemPromptId: raw.systemPromptId,
    skillIds: raw.skillIds,
    toolPolicyOverrides: raw.toolPolicyOverrides,
    repoBinding: raw.repoBinding,
    allowProactivePings: raw.allowProactivePings === true,
    createdAt: raw.createdAt ?? fallback.createdAt,
    updatedAt: raw.updatedAt ?? fallback.updatedAt,
  };
}

function parseRegistry(raw: string): Agent[] {
  try {
    const parsed = JSON.parse(raw) as { entries?: Partial<Agent>[] };
    const entries = Array.isArray(parsed.entries) ? parsed.entries.map(normalizeAgent) : [];
    return entries.length > 0 ? entries : [defaultAgent()];
  } catch {
    return [defaultAgent()];
  }
}

function serializeRegistry(entries: Agent[]): string {
  return JSON.stringify({ entries }, null, 2);
}

function createAgentsStore() {
  function loadFromLocalStorage(): Agent[] {
    if (typeof localStorage === "undefined") return [defaultAgent()];
    try {
      const raw = localStorage.getItem(AGENTS_STORAGE_KEY);
      if (raw) return parseRegistry(raw);
    } catch {
      /* quota / unavailable */
    }
    return [defaultAgent()];
  }

  const { subscribe, set, update } = writable<AgentsState>({
    entries: loadFromLocalStorage(),
    initialized: false,
  });

  // Mirrors settings.ts: localStorage is written immediately on every change, disk mirroring
  // is gated until hydrateFromDisk() has run once so an empty initial store can't clobber a
  // good on-disk registry.
  let diskHydrated = false;
  subscribe((state) => {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(AGENTS_STORAGE_KEY, serializeRegistry(state.entries));
      } catch {
        /* quota */
      }
    }
    if (diskHydrated) {
      void writeAgentsRegistry(serializeRegistry(state.entries));
    }
  });

  async function hydrateFromDisk(): Promise<void> {
    try {
      const raw = await readAgentsRegistry();
      if (raw) {
        update((s) => ({ ...s, entries: parseRegistry(raw), initialized: true }));
      } else {
        await writeAgentsRegistry(serializeRegistry(get({ subscribe }).entries));
        update((s) => ({ ...s, initialized: true }));
      }
    } catch {
      /* disk unavailable (web build / no permission) — localStorage stays authoritative */
    } finally {
      diskHydrated = true;
    }
  }

  function addAgent(name: string, description = "", role: AgentRole = "standalone"): Agent {
    const state = get({ subscribe });
    let id = slugify(name);
    let attempt = 0;
    while (state.entries.some((e) => e.id === id)) {
      attempt++;
      id = `${slugify(name)}-${attempt}`;
    }
    const now = Date.now();
    const entry: Agent = {
      id,
      name,
      description,
      role,
      model: "",
      allowProactivePings: false,
      createdAt: now,
      updatedAt: now,
    };
    update((s) => ({ ...s, entries: [...s.entries, entry] }));
    return entry;
  }

  function removeAgent(id: string) {
    update((s) => ({ ...s, entries: s.entries.filter((e) => e.id !== id) }));
  }

  function updateAgent(id: string, patch: Partial<Omit<Agent, "id" | "createdAt">>) {
    update((s) => ({
      ...s,
      entries: s.entries.map((e) => (e.id === id ? { ...e, ...patch, updatedAt: Date.now() } : e)),
    }));
  }

  function setRole(id: string, role: AgentRole) {
    updateAgent(id, { role });
  }

  function setToolPolicyOverride(id: string, overrides: Partial<ToolPolicyState> | undefined) {
    updateAgent(id, { toolPolicyOverrides: overrides });
  }

  function setAllowProactivePings(id: string, allow: boolean) {
    updateAgent(id, { allowProactivePings: allow });
  }

  function setRepoBinding(id: string, repoBinding: string | undefined) {
    updateAgent(id, { repoBinding });
  }

  function setProviderModel(id: string, provider: ChatBackend | undefined, model: string) {
    updateAgent(id, { provider, model });
  }

  return {
    subscribe,
    hydrateFromDisk,
    addAgent,
    removeAgent,
    updateAgent,
    setRole,
    setToolPolicyOverride,
    setAllowProactivePings,
    setRepoBinding,
    setProviderModel,
    clear: () => set({ entries: [defaultAgent()], initialized: false }),
  };
}

export const agents = createAgentsStore();
export const DEFAULT_STANDALONE_AGENT_ID = DEFAULT_AGENT_ID;

void agents.hydrateFromDisk();
