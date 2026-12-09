<script lang="ts">
  import { chat, activeSession } from "$lib/stores/chat";
  import { agents, DEFAULT_STANDALONE_AGENT_ID } from "$lib/stores/agents";
  import { settings } from "$lib/stores/settings";
  import AppIcon from "$lib/components/AppIcon.svelte";
  import ShellTabBubble from "../workbench/ShellTabBubble.svelte";
  import UsersIcon from "phosphor-svelte/lib/UsersIcon";

  let { onOpenAgentPicker }: { onOpenAgentPicker?: () => void } = $props();

  let uniformTabWidth = $derived($settings.editor.uniformTabWidth);
  let uniformTabWidthPx = $derived($settings.editor.uniformTabWidthPx);

  // One chat per agent (no "+ new chat" — selecting a different agent via the picker is how you
  // switch chats now). The active agent's name/description is resolved for the pill label.
  let activeAgentId = $derived($activeSession?.agentId ?? DEFAULT_STANDALONE_AGENT_ID);
  let activeAgentName = $derived(
    $agents.entries.find((a) => a.id === activeAgentId)?.name ?? "Assistant"
  );
</script>

<div class="chat-tab-bar-root">
  <button
    type="button"
    class="hdr-tab-aux-btn"
    onclick={() => onOpenAgentPicker?.()}
    title="Switch agent"
    aria-label="Switch agent"
  >
    <UsersIcon size={14} />
  </button>
  <div class="tab-strip-scroll-wrap">
    <div class="tabs-scroll" role="tablist" aria-label="Active chat">
      {#if $activeSession}
        <div class="hdr-tab-slot" data-session={$activeSession.id}>
          <ShellTabBubble
            title={`${activeAgentName} — ${$activeSession.title}`}
            active
            uniformWidth={uniformTabWidth}
            uniformWidthPx={uniformTabWidthPx}
            onActivate={() => {}}
            onClose={() => chat.closeSession($activeSession.id)}
          >
            {#snippet icon()}
              <AppIcon name="chat-lines" size={11} />
            {/snippet}
          </ShellTabBubble>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .chat-tab-bar-root {
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    height: 100%;
    min-height: 0;
    min-width: 0;
    padding: 0 6px 0 0;
    border: none;
    outline: none;
    box-shadow: none;
  }

  .tabs-scroll {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 4px;
    height: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    min-width: 0;
    padding-left: var(--workbench-tab-strip-inner-padding-left, 8px);
  }

  .hdr-tab-slot {
    flex: 0 0 auto;
  }

  .hdr-tab-aux-btn {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: 9999px;
    background: var(--workbench-control-bg, var(--secondary));
    color: var(--muted-foreground);
    cursor: pointer;
  }

  .hdr-tab-aux-btn:hover {
    background: var(--workbench-control-active-bg, var(--muted));
    color: var(--foreground);
  }

  .hdr-tab-aux-btn :global(svg) {
    width: 12px;
    height: 12px;
  }

  .hdr-tab-aux-btn:focus-visible {
    outline: 1px solid var(--ring);
    outline-offset: 2px;
  }
</style>
