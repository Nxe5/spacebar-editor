<script lang="ts">
  import { agents, type Agent, type AgentRole } from "$lib/stores/agents";
  import { settings, type ChatBackend } from "$lib/stores/settings";
  import { modelsVisibleInPicker } from "$lib/modelPicker";
  import { crossAgentTrace } from "$lib/agent/crossAgentTrace";
  import { agentApprovals } from "$lib/stores/agentApprovals";

  let {
    open = false,
    onClose,
    onSelect,
  }: { open: boolean; onClose: () => void; onSelect?: (agentId: string) => void } = $props();

  let tab = $state<"roster" | "trace" | "approvals">("roster");

  function formatApprovalInput(input: unknown): string {
    if (!input || typeof input !== "object" || Object.keys(input as object).length === 0) return "";
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }
  let createName = $state("");
  let createRole = $state<AgentRole>("worker");

  const ROLES: AgentRole[] = ["standalone", "worker", "orchestrator"];
  const ROLE_LABELS: Record<AgentRole, string> = {
    standalone: "Standalone",
    worker: "Worker",
    orchestrator: "Orchestrator",
  };

  const PROVIDERS: ChatBackend[] = ["anthropic", "deepseek", "glm", "kimi", "ollama", "llamacpp"];
  const PROVIDER_LABELS: Record<ChatBackend, string> = {
    anthropic: "Anthropic",
    deepseek: "DeepSeek",
    glm: "GLM (Z.ai)",
    kimi: "Kimi (Moonshot)",
    ollama: "Ollama",
    llamacpp: "llama.cpp",
  };

  function modelsForProvider(provider: ChatBackend): Array<{ id: string; name: string }> {
    const st = $settings;
    switch (provider) {
      case "anthropic":
        return modelsVisibleInPicker(st.anthropicModels);
      case "deepseek":
        return modelsVisibleInPicker(st.deepseekModels);
      case "glm":
        return modelsVisibleInPicker(st.glmModels);
      case "kimi":
        return modelsVisibleInPicker(st.kimiModels);
      case "ollama":
        return modelsVisibleInPicker(st.ollamaModels);
      case "llamacpp":
        return modelsVisibleInPicker(st.llamacppModels);
    }
  }

  function onProviderChange(entry: Agent, provider: ChatBackend) {
    const firstModel = modelsForProvider(provider)[0]?.id ?? "";
    agents.setProviderModel(entry.id, provider, firstModel);
  }

  function onModelChange(entry: Agent, model: string) {
    agents.setProviderModel(entry.id, entry.provider ?? $settings.chatBackend, model);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") onClose();
  }

  function createAgent() {
    const name = createName.trim();
    if (!name) return;
    agents.addAgent(name, "", createRole);
    createName = "";
  }

  function remove(entry: Agent) {
    if (entry.id === "standalone-default") return;
    agents.removeAgent(entry.id);
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="roster-backdrop" role="presentation" onclick={onClose}>
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
    <div
      class="roster-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-roster-title"
      onclick={(e) => e.stopPropagation()}
    >
      <header class="roster-header">
        <div>
          <h3 id="agent-roster-title">Agents</h3>
          <p class="roster-subtitle">Roster, roles, and inter-agent messaging — dev preview.</p>
        </div>
        <button class="icon-close" aria-label="Close" onclick={onClose}>✕</button>
      </header>

      <div class="roster-tabs" role="tablist">
        <button class="roster-tab" class:active={tab === "roster"} onclick={() => (tab = "roster")}>Roster</button>
        <button class="roster-tab" class:active={tab === "trace"} onclick={() => (tab = "trace")}>Activity trace</button>
        <button class="roster-tab" class:active={tab === "approvals"} onclick={() => (tab = "approvals")}>
          Approvals{$agentApprovals.length > 0 ? ` (${$agentApprovals.length})` : ""}
        </button>
      </div>

      {#if tab === "roster"}
        <div class="roster-global-row">
          <label class="roster-mute">
            <input
              type="checkbox"
              checked={$settings.muteAllProactivePings}
              onchange={(e) => settings.setMuteAllProactivePings(e.currentTarget.checked)}
            />
            Mute all proactive pings (global)
          </label>
        </div>

        <div class="roster-list">
          {#each $agents.entries as entry (entry.id)}
            <div class="roster-row">
              <div class="roster-row-main">
                <span class="roster-name">{entry.name}</span>
                <span class="roster-role-badge" data-role={entry.role}>{ROLE_LABELS[entry.role]}</span>
                {#if entry.repoBinding}
                  <span class="roster-repo" title={entry.repoBinding}>{entry.repoBinding.split("/").pop()}</span>
                {/if}
                {#if onSelect}
                  <button class="roster-open-chat" onclick={() => onSelect?.(entry.id)}>Open chat</button>
                {/if}
              </div>
              {#if entry.description}
                <p class="roster-description">{entry.description}</p>
              {/if}
              <div class="roster-row-controls">
                <div class="roster-role-buttons" role="group" aria-label="Role">
                  {#each ROLES as role (role)}
                    <button
                      class="roster-role-btn"
                      class:active={entry.role === role}
                      onclick={() => agents.setRole(entry.id, role)}
                    >
                      {ROLE_LABELS[role]}
                    </button>
                  {/each}
                </div>
                <select
                  class="roster-provider-select"
                  value={entry.provider ?? $settings.chatBackend}
                  onchange={(e) => onProviderChange(entry, e.currentTarget.value as ChatBackend)}
                >
                  {#each PROVIDERS as provider (provider)}
                    <option value={provider}>{PROVIDER_LABELS[provider]}</option>
                  {/each}
                </select>
                <select
                  class="roster-model-select"
                  value={entry.model}
                  onchange={(e) => onModelChange(entry, e.currentTarget.value)}
                >
                  {#if !entry.model}
                    <option value="">Follow global model</option>
                  {/if}
                  {#each modelsForProvider(entry.provider ?? $settings.chatBackend) as m (m.id)}
                    <option value={m.id}>{m.name}</option>
                  {/each}
                </select>
                <label class="roster-ping-toggle">
                  <input
                    type="checkbox"
                    checked={entry.allowProactivePings}
                    onchange={(e) => agents.setAllowProactivePings(entry.id, e.currentTarget.checked)}
                  />
                  Allow proactive pings
                </label>
                {#if entry.id !== "standalone-default"}
                  <button class="roster-remove" onclick={() => remove(entry)}>Remove</button>
                {/if}
              </div>
            </div>
          {/each}
        </div>

        <div class="roster-create">
          <input
            class="roster-create-input"
            type="text"
            placeholder="New agent name"
            bind:value={createName}
            onkeydown={(e) => e.key === "Enter" && createAgent()}
          />
          <select class="roster-create-role" bind:value={createRole}>
            {#each ROLES as role (role)}
              <option value={role}>{ROLE_LABELS[role]}</option>
            {/each}
          </select>
          <button class="roster-create-btn" onclick={createAgent} disabled={!createName.trim()}>Add agent</button>
        </div>
      {:else if tab === "trace"}
        <div class="trace-list">
          {#if $crossAgentTrace.length === 0}
            <p class="trace-empty">No inter-agent messages yet.</p>
          {:else}
            {#each $crossAgentTrace.slice().reverse() as line (line.event.id)}
              <div class="trace-row" data-kind={line.event.kind}>
                <span class="trace-summary">{line.summary}</span>
                <span class="trace-time">{new Date(line.event.at).toLocaleTimeString()}</span>
              </div>
            {/each}
          {/if}
        </div>
      {:else}
        <div class="trace-list">
          {#if $agentApprovals.length === 0}
            <p class="trace-empty">No pending approvals.</p>
          {:else}
            {#each $agentApprovals as req (req.id)}
              <div class="approval-row">
                <div class="approval-row-main">
                  <span class="approval-agent">{req.agentName}</span>
                  <span class="approval-tool">{req.tool}</span>
                  <span class="trace-time">{new Date(req.requestedAt).toLocaleTimeString()}</span>
                </div>
                {#if formatApprovalInput(req.input)}
                  <pre class="approval-input">{formatApprovalInput(req.input)}</pre>
                {/if}
                <div class="approval-actions">
                  <button class="approval-approve" onclick={() => agentApprovals.resolve(req.id, true)}>Approve</button>
                  <button class="approval-deny" onclick={() => agentApprovals.resolve(req.id, false)}>Deny</button>
                </div>
              </div>
            {/each}
          {/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .roster-backdrop {
    position: fixed;
    inset: 0;
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    background: rgba(0, 0, 0, 0.6);
  }

  .roster-modal {
    width: min(720px, 100%);
    height: min(80vh, 760px);
    display: flex;
    flex-direction: column;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--background);
    box-shadow: 0 20px 56px rgba(0, 0, 0, 0.45);
    overflow: hidden;
  }

  .roster-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .roster-header h3 {
    margin: 0;
    font-size: 1.0625rem;
    font-weight: 600;
  }

  .roster-subtitle {
    margin: 0.25rem 0 0;
    font-size: 0.8125rem;
    color: var(--muted-foreground);
  }

  .icon-close {
    background: transparent;
    border: none;
    cursor: pointer;
    font-size: 0.9rem;
    color: var(--muted-foreground);
    padding: 0.25rem;
  }

  .roster-tabs {
    display: flex;
    gap: 0.25rem;
    padding: 0.5rem 1.25rem 0;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .roster-tab {
    background: transparent;
    border: none;
    padding: 0.5rem 0.75rem;
    cursor: pointer;
    font-size: 0.85rem;
    color: var(--muted-foreground);
    border-bottom: 2px solid transparent;
  }

  .roster-tab.active {
    color: var(--foreground);
    border-bottom-color: var(--primary, currentColor);
  }

  .roster-global-row {
    padding: 0.75rem 1.25rem 0;
    flex-shrink: 0;
  }

  .roster-mute {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.85rem;
  }

  .roster-list {
    flex: 1;
    overflow-y: auto;
    padding: 0.75rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .roster-row {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.75rem;
  }

  .roster-row-main {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .roster-name {
    font-weight: 600;
    font-size: 0.9rem;
  }

  .roster-role-badge {
    font-size: 0.7rem;
    padding: 0.1rem 0.45rem;
    border-radius: 999px;
    background: var(--muted, rgba(128, 128, 128, 0.2));
    color: var(--muted-foreground);
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .roster-repo {
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .roster-open-chat {
    margin-left: auto;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.15rem 0.55rem;
    font-size: 0.72rem;
    cursor: pointer;
    background: var(--muted, rgba(128, 128, 128, 0.15));
    color: var(--foreground);
  }

  .roster-description {
    margin: 0.35rem 0 0;
    font-size: 0.8rem;
    color: var(--muted-foreground);
  }

  .roster-row-controls {
    margin-top: 0.6rem;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .roster-role-buttons {
    display: flex;
    gap: 0.25rem;
  }

  .roster-role-btn {
    border: 1px solid var(--border);
    background: transparent;
    border-radius: 6px;
    padding: 0.2rem 0.5rem;
    font-size: 0.75rem;
    cursor: pointer;
    color: var(--muted-foreground);
  }

  .roster-role-btn.active {
    background: var(--muted, rgba(128, 128, 128, 0.25));
    color: var(--foreground);
  }

  .roster-provider-select,
  .roster-model-select {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.15rem 0.4rem;
    font-size: 0.75rem;
    background: var(--background);
    color: var(--foreground);
    max-width: 10rem;
  }

  .roster-ping-toggle {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.78rem;
    color: var(--muted-foreground);
  }

  .roster-remove {
    background: transparent;
    border: none;
    color: var(--destructive, #e5484d);
    font-size: 0.78rem;
    cursor: pointer;
    margin-left: auto;
  }

  .roster-create {
    display: flex;
    gap: 0.5rem;
    padding: 0.75rem 1.25rem;
    border-top: 1px solid var(--border);
    flex-shrink: 0;
  }

  .roster-create-input {
    flex: 1;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.4rem 0.6rem;
    font-size: 0.85rem;
    background: var(--background);
    color: var(--foreground);
  }

  .roster-create-role {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.4rem 0.6rem;
    font-size: 0.85rem;
    background: var(--background);
    color: var(--foreground);
  }

  .roster-create-btn {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.4rem 0.75rem;
    font-size: 0.85rem;
    cursor: pointer;
    background: var(--muted, rgba(128, 128, 128, 0.15));
  }

  .roster-create-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .trace-list {
    flex: 1;
    overflow-y: auto;
    padding: 0.75rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .trace-empty {
    color: var(--muted-foreground);
    font-size: 0.85rem;
  }

  .trace-row {
    display: flex;
    justify-content: space-between;
    gap: 0.75rem;
    font-size: 0.8rem;
    padding: 0.35rem 0.5rem;
    border-radius: 6px;
    background: var(--muted, rgba(128, 128, 128, 0.08));
  }

  .trace-row[data-kind="suppressed"],
  .trace-row[data-kind="rejected"] {
    color: var(--destructive, #e5484d);
  }

  .trace-time {
    color: var(--muted-foreground);
    flex-shrink: 0;
  }

  .approval-row {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 0.6rem 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .approval-row-main {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .approval-agent {
    font-weight: 600;
    font-size: 0.85rem;
  }

  .approval-tool {
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .approval-input {
    margin: 0;
    font-family: ui-monospace, monospace;
    font-size: 0.72rem;
    background: var(--muted, rgba(128, 128, 128, 0.08));
    border-radius: 6px;
    padding: 0.4rem 0.5rem;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 8rem;
    overflow-y: auto;
  }

  .approval-actions {
    display: flex;
    gap: 0.5rem;
  }

  .approval-approve,
  .approval-deny {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.2rem 0.7rem;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .approval-approve {
    background: var(--muted, rgba(128, 128, 128, 0.15));
    color: var(--foreground);
  }

  .approval-deny {
    background: transparent;
    color: var(--destructive, #e5484d);
  }
</style>
