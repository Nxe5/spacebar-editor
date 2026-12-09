/**
 * Headless micro-benchmarks for spec 58 (no GUI needed).
 * Run: pnpm perf:micro
 *
 * Covers the two hot paths that can be measured without a webview:
 *   F2  per-keystroke editor -> store cost
 *   F3  project-state serialization cost and size
 */
import { Text } from "@codemirror/state";
import { files } from "../../src/lib/stores/files";

function time(label: string, iterations: number, fn: () => void): { label: string; perOpMs: number; totalMs: number } {
  for (let i = 0; i < Math.min(20, iterations); i++) fn(); // warm up
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  const totalMs = performance.now() - start;
  return { label, perOpMs: totalMs / iterations, totalMs };
}

function fmt(n: number): string {
  return n < 1 ? n.toFixed(4) : n.toFixed(2);
}

function makeDoc(lines: number): string {
  const line = "const value = computeSomething(argumentOne, argumentTwo); // padding comment text";
  return Array.from({ length: lines }, () => line).join("\n");
}

const rows: string[] = [];

// ---- F2: keystroke path -------------------------------------------------
for (const lineCount of [100, 5000, 20000]) {
  const content = makeDoc(lineCount);
  const doc = Text.of(content.split("\n"));
  const toStr = time(`doc.toString() (${lineCount} lines)`, 300, () => {
    doc.toString();
  });
  rows.push(`| ${toStr.label} | ${fmt(toStr.perOpMs)} |`);
}

for (const tabs of [1, 10, 30]) {
  files.setWorkspacePath("/ws");
  for (let i = 0; i < tabs; i++) {
    files.openFile({
      path: `/ws/src/file${i}.ts`,
      name: `file${i}.ts`,
      content: "x",
      isDirty: false,
      language: "typescript",
    });
  }
  let subscribers = 0;
  const unsubs = Array.from({ length: 8 }, () => files.subscribe(() => subscribers++));
  const big = makeDoc(5000);
  const r = time(`files.updateFileContent (${tabs} tabs, 8 subscribers, 5k-line string)`, 2000, () => {
    files.updateFileContent("/ws/src/file0.ts", big);
  });
  rows.push(`| ${r.label} | ${fmt(r.perOpMs)} |`);
  unsubs.forEach((u) => u());
  for (let i = 0; i < tabs; i++) files.closeFile(`/ws/src/file${i}.ts`);
}

// ---- F3: persistence ----------------------------------------------------
type Msg = { id: string; role: string; content: string; timestamp: number; toolInput?: unknown };
function makeSession(messageCount: number, withArchive: boolean) {
  const body = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(25); // ~1.4 KB
  const messages: Msg[] = Array.from({ length: messageCount }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 ? "assistant" : "user",
    content: body,
    timestamp: i,
    toolInput: i % 3 === 0 ? { path: "src/a.ts", content: body } : undefined,
  }));
  return {
    id: crypto.randomUUID(),
    title: "session",
    messages,
    updatedAt: 0,
    preCompactionMessages: withArchive ? messages : undefined,
  };
}

const persistRows: string[] = [];
for (const [open, history, perSession, archive] of [
  [1, 5, 50, false],
  [3, 40, 200, false],
  [3, 80, 200, true],
] as const) {
  const state = {
    version: 1,
    chat: {
      sessions: Array.from({ length: open }, () => makeSession(perSession, archive)),
      history: Array.from({ length: history }, () => makeSession(perSession, archive)),
    },
  };
  let pretty = "";
  let compact = "";
  const p = time("pretty", 5, () => {
    pretty = JSON.stringify(state, null, 2);
  });
  const c = time("compact", 5, () => {
    compact = JSON.stringify(state);
  });
  const oneSession = JSON.stringify(state.chat.sessions[0]);
  const s = time("one session", 50, () => {
    JSON.stringify(state.chat.sessions[0]);
  });
  persistRows.push(
    `| ${open}+${history} sessions x ${perSession} msgs${archive ? " + archive" : ""} | ${(pretty.length / 1e6).toFixed(1)} MB | ${fmt(p.perOpMs)} | ${(compact.length / 1e6).toFixed(1)} MB | ${fmt(c.perOpMs)} | ${(oneSession.length / 1e6).toFixed(2)} MB | ${fmt(s.perOpMs)} |`
  );
}

console.log("## Editor hot path (F2)\n");
console.log("| operation | ms/op |\n|---|---|");
console.log(rows.join("\n"));
console.log("\n## Project-state serialization (F3) — runs on the UI thread\n");
console.log(
  "| shape | pretty size | pretty ms | compact size | compact ms | 1 session size | 1 session ms |\n|---|---|---|---|---|---|---|"
);
console.log(persistRows.join("\n"));
