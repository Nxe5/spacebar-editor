<script lang="ts">
  import { settings, type HarnessId } from "$lib/stores/settings";

  const OPTIONS: Array<{ id: HarnessId; label: string; trust: string; description: string }> = [
    {
      id: "builtin",
      label: "Built-in",
      trust: "sandboxed",
      description:
        "Runs entirely in-process — tool execution, approvals, and context stay inside this app's existing sandbox.",
    },
  ];
</script>

<div class="stack">
  <h3 class="title">Harness</h3>
  <p class="note">
    The harness is which agent-loop implementation actually drives a conversation — streaming
    the model, running tools, and deciding when to stop. Spacebar's own loop is the only option
    today; this section exists so a future external harness (a separate local process you bring
    yourself) can be selected here without any other change to how chats work.
  </p>

  <div class="harness-list">
    {#each OPTIONS as option (option.id)}
      <div class="harness-row">
        <div class="harness-row-main">
          <span class="harness-name">{option.label}</span>
          <span class="harness-trust" data-trust={option.trust}>{option.trust}</span>
        </div>
        <p class="note">{option.description}</p>
        <div class="tool-rule-toggle" role="group" aria-label="Select harness">
          <button
            type="button"
            class="tool-rule-btn"
            class:active={$settings.harness.active === option.id}
            onclick={() => settings.setHarnessActive(option.id)}
          >
            {$settings.harness.active === option.id ? "Active" : "Select"}
          </button>
        </div>
      </div>
    {/each}
  </div>

  <p class="note muted">
    Only one harness exists today, so this has no visible effect yet — it's wired up ahead of an
    external adapter so adding one later is a settings change, not a rearchitecture.
  </p>
</div>

<style>
  .stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .title {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: #e8e8e8;
  }

  .note {
    margin: 0;
    font-size: 12px;
    line-height: 1.45;
    color: #737373;
  }

  .note.muted {
    color: #5c5c5c;
  }

  .harness-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .harness-row {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .harness-row-main {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .harness-name {
    font-weight: 600;
    font-size: 13px;
    color: #e8e8e8;
  }

  .harness-trust {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--muted, rgba(128, 128, 128, 0.2));
    color: var(--muted-foreground);
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .tool-rule-toggle {
    display: flex;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
    flex-shrink: 0;
    width: fit-content;
  }

  .tool-rule-btn {
    padding: 4px 10px;
    font-size: 10px;
    text-transform: capitalize;
    border: none;
    background: var(--background);
    color: var(--muted-foreground);
    cursor: pointer;
  }

  .tool-rule-btn:hover {
    color: var(--foreground);
    background: var(--accent);
  }

  .tool-rule-btn.active {
    background: color-mix(in srgb, var(--primary) 25%, var(--background));
    color: var(--foreground);
  }
</style>
