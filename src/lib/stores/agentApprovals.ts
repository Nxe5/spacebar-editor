import { writable } from "svelte/store";

/**
 * Approval queue for headless (Worker/Orchestrator) agent tool calls. Mirrors the shape of
 * ChatPane.svelte's `pendingToolApproval`/`toolApprovalResolve`, except keyed by request id
 * rather than a single closure variable — multiple agents can have simultaneous pending
 * approvals once more than one agent loop can run concurrently (see scheduler.ts).
 *
 * No timeout, no auto-default: a pending request waits for an explicit human decision exactly
 * like the main chat UI's tool-approval prompt already does.
 */
export interface PendingAgentApproval {
  id: string;
  agentId: string;
  agentName: string;
  tool: string;
  input: unknown;
  requestedAt: number;
}

function createAgentApprovalsStore() {
  const pending = writable<PendingAgentApproval[]>([]);
  const resolvers = new Map<string, (approved: boolean) => void>();

  function request(agentId: string, agentName: string, tool: string, input: unknown): Promise<boolean> {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      resolvers.set(id, resolve);
      pending.update((list) => [...list, { id, agentId, agentName, tool, input, requestedAt: Date.now() }]);
    });
  }

  function resolve(id: string, approved: boolean) {
    const resolver = resolvers.get(id);
    if (!resolver) return;
    resolvers.delete(id);
    resolver(approved);
    pending.update((list) => list.filter((p) => p.id !== id));
  }

  return {
    subscribe: pending.subscribe,
    request,
    resolve,
  };
}

export const agentApprovals = createAgentApprovalsStore();
