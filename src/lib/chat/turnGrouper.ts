/**
 * Identity-stable turn grouping for the chat list (spec 58, Phase 5).
 *
 * `groupAgentTurns` builds a fresh block object for every turn on every call.
 * Called per reactive update (about 12 times a second while streaming) that gives
 * every historical `AgentActivityFeed` a new `turn` prop each time, and re-rolls
 * the random `statusLabel` of turns that have none. This wrapper reuses the
 * blocks of turns whose messages did not change, so only the tail is rebuilt.
 *
 * It relies on the chat store being immutable: messages are only ever appended
 * as new objects or dropped, never edited in place.
 */
import { groupAgentTurns } from "../agent/activity";

type Messages = Parameters<typeof groupAgentTurns>[0];
type Block = ReturnType<typeof groupAgentTurns>[number];

export interface TurnGrouper {
  /** Blocks for `messages`, reusing object identity for unchanged turns. */
  group(messages: Messages): Block[];
  reset(): void;
}

function commonPrefixLength(a: Messages, b: Messages): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

export function createTurnGrouper(): TurnGrouper {
  let prevMessages: Messages = [];
  let prevBlocks: Block[] = [];
  /** Exclusive end index (into the message list) of each block in `prevBlocks`. */
  let prevEnds: number[] = [];

  return {
    group(messages) {
      if (messages === prevMessages) return prevBlocks;

      const prefix = commonPrefixLength(prevMessages, messages);

      // A block can be reused when it is complete and unchanged. The last previous
      // block may still have been growing. An agent turn's "final assistant" check
      // also looks at the message right after it, so that message (index `end`)
      // must be inside the unchanged prefix too; a user block has no lookahead.
      let reuse = 0;
      while (reuse < prevBlocks.length - 1) {
        const end = prevEnds[reuse];
        const unchanged = prevBlocks[reuse].kind === "user" ? end <= prefix : end < prefix;
        if (!unchanged) break;
        reuse++;
      }

      const start = reuse > 0 ? prevEnds[reuse - 1] : 0;
      let tail = groupAgentTurns(start === 0 ? messages : messages.slice(start));
      if (start > 0) {
        // `endIndex` is relative to the slice that was grouped; make it absolute.
        tail = tail.map((b) =>
          b.kind === "agent-turn" ? { ...b, endIndex: b.endIndex + start } : b
        );
      }

      const ends: number[] = prevEnds.slice(0, reuse);
      let pos = start;
      for (const block of tail) {
        pos = block.kind === "user" ? pos + 1 : block.endIndex;
        ends.push(pos);
      }

      prevBlocks = [...prevBlocks.slice(0, reuse), ...tail];
      prevEnds = ends;
      prevMessages = messages;
      return prevBlocks;
    },
    reset() {
      prevMessages = [];
      prevBlocks = [];
      prevEnds = [];
    },
  };
}
