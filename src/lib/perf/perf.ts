/**
 * Performance instrumentation (spec 58, Phase 0).
 *
 * Records IPC round-trip times and main-thread stalls so slow commands can be
 * ranked with data. Off in production unless `localStorage["sidebar.perf"]`
 * is "1". In the console: `__spacebarPerf.report()` / `.reset()`.
 */

export const PERF_STORAGE_KEY = "sidebar.perf";
export const STALL_THRESHOLD_MS = 100;
const MAX_SAMPLES = 5000;
const MAX_STALLS = 500;

export interface IpcSample {
  name: string;
  ms: number;
  at: number;
}

export interface StallSample {
  ms: number;
  at: number;
  /** IPC commands in flight (or finished within the stall window) when it happened. */
  suspects: string[];
}

export interface IpcSummaryRow {
  name: string;
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedAsc.length) - 1;
  return sortedAsc[Math.min(Math.max(rank, 0), sortedAsc.length - 1)];
}

export function summarizeIpc(samples: IpcSample[]): IpcSummaryRow[] {
  const byName = new Map<string, number[]>();
  for (const s of samples) {
    const list = byName.get(s.name);
    if (list) list.push(s.ms);
    else byName.set(s.name, [s.ms]);
  }
  const rows: IpcSummaryRow[] = [];
  for (const [name, values] of byName) {
    values.sort((a, b) => a - b);
    rows.push({
      name,
      count: values.length,
      p50: round(percentile(values, 50)),
      p95: round(percentile(values, 95)),
      max: round(values[values.length - 1]),
    });
  }
  return rows.sort((a, b) => b.p95 - a.p95);
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

export function isPerfEnabled(): boolean {
  try {
    if (import.meta.env?.DEV) return true;
  } catch {
    /* not a Vite build */
  }
  try {
    return globalThis.localStorage?.getItem(PERF_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export class PerfRecorder {
  readonly ipc: IpcSample[] = [];
  readonly stalls: StallSample[] = [];
  private inflight = new Map<number, string>();
  private recent: { name: string; end: number }[] = [];
  private seq = 0;

  constructor(private now: () => number = () => performance.now()) {}

  /** Wrap an invoke-shaped function so each call is timed. */
  wrapInvoke<A extends unknown[], R>(
    invoke: (cmd: string, ...rest: A) => Promise<R>
  ): (cmd: string, ...rest: A) => Promise<R> {
    return async (cmd, ...rest) => {
      const id = this.seq++;
      const start = this.now();
      this.inflight.set(id, cmd);
      try {
        return await invoke(cmd, ...rest);
      } finally {
        const end = this.now();
        this.inflight.delete(id);
        this.recordIpc(cmd, end - start, end);
        this.recent.push({ name: cmd, end });
        if (this.recent.length > 50) this.recent.shift();
      }
    };
  }

  recordIpc(name: string, ms: number, at = this.now()): void {
    this.ipc.push({ name, ms, at });
    if (this.ipc.length > MAX_SAMPLES) this.ipc.shift();
  }

  /** Record a main-thread stall; attributes in-flight and just-finished IPC calls. */
  recordStall(ms: number, at = this.now()): void {
    const windowStart = at - ms;
    const suspects = new Set<string>(this.inflight.values());
    for (const r of this.recent) if (r.end >= windowStart) suspects.add(r.name);
    this.stalls.push({ ms: round(ms), at, suspects: [...suspects] });
    if (this.stalls.length > MAX_STALLS) this.stalls.shift();
  }

  reset(): void {
    this.ipc.length = 0;
    this.stalls.length = 0;
    this.recent.length = 0;
  }

  report(): string {
    const lines: string[] = ["## IPC round-trip (ms)", "", "| command | n | p50 | p95 | max |", "|---|---|---|---|---|"];
    for (const r of summarizeIpc(this.ipc)) {
      lines.push(`| ${r.name} | ${r.count} | ${r.p50} | ${r.p95} | ${r.max} |`);
    }
    lines.push("", `## Main-thread stalls > ${STALL_THRESHOLD_MS} ms: ${this.stalls.length}`, "");
    if (this.stalls.length > 0) {
      lines.push("| ms | suspects |", "|---|---|");
      for (const s of [...this.stalls].sort((a, b) => b.ms - a.ms).slice(0, 20)) {
        lines.push(`| ${s.ms} | ${s.suspects.join(", ") || "-"} |`);
      }
    }
    return lines.join("\n");
  }
}

export const perf = new PerfRecorder();

/** Measure gaps between animation frames; a gap well over a frame means the main thread was blocked. */
export function startStallDetector(
  recorder: PerfRecorder,
  thresholdMs = STALL_THRESHOLD_MS
): () => void {
  if (typeof requestAnimationFrame !== "function" || typeof document === "undefined") {
    return () => {};
  }
  let last = performance.now();
  let raf = 0;
  let stopped = false;

  const tick = () => {
    if (stopped) return;
    const now = performance.now();
    // Hidden tabs throttle rAF heavily; those gaps are not stalls.
    if (document.visibilityState === "visible" && now - last > thresholdMs) {
      recorder.recordStall(now - last, now);
    }
    last = now;
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  const onVisibility = () => {
    last = performance.now();
  };
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

let initialized = false;

export function initPerf(): void {
  if (initialized || typeof window === "undefined" || !isPerfEnabled()) return;
  initialized = true;
  startStallDetector(perf);
  (window as unknown as { __spacebarPerf: unknown }).__spacebarPerf = {
    report: () => {
      const text = perf.report();
      console.log(text);
      return text;
    },
    reset: () => perf.reset(),
    recorder: perf,
  };
}
