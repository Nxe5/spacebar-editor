/**
 * Aggregates the inter-agent delivery trace (agentInbox.ts) into a display-ready timeline for
 * the cross-agent activity view (Phase 6c). Each `send_message` tool call already renders as a
 * normal row in the *calling* agent's own per-session activity feed (src/lib/agent/activity.ts) —
 * this aggregator is only for the separate "who delegated to whom" view spanning all agents.
 */
import { derived } from "svelte/store";
import { agentInbox, type TraceEvent } from "../stores/agentInbox";
import { agents } from "../stores/agents";

export interface TraceLine {
  event: TraceEvent;
  fromName: string;
  toName: string;
  summary: string;
}

function agentName(entries: { id: string; name: string }[], id: string): string {
  return entries.find((e) => e.id === id)?.name ?? id;
}

function summarize(event: TraceEvent, fromName: string, toName: string): string {
  switch (event.kind) {
    case "enqueued":
      return `${fromName} → ${toName}: queued`;
    case "delivered":
      return `${fromName} → ${toName}: delivered`;
    case "suppressed":
      return `${fromName} → ${toName}: suppressed (${event.reason ?? "unknown"})`;
    case "rejected":
      return `${fromName} → ${toName}: rejected (${event.reason ?? "unknown"})`;
  }
}

export const crossAgentTrace = derived([agentInbox, agents], ([$inbox, $agents]): TraceLine[] => {
  return $inbox.trace.map((event) => {
    const fromName = agentName($agents.entries, event.fromAgentId);
    const toName = agentName($agents.entries, event.toAgentId);
    return { event, fromName, toName, summary: summarize(event, fromName, toName) };
  });
});
