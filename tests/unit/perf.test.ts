import { describe, expect, it } from "vitest";
import { PerfRecorder, percentile, summarizeIpc } from "../../src/lib/perf/perf";

describe("percentile", () => {
  it("returns 0 for empty input", () => {
    expect(percentile([], 95)).toBe(0);
  });

  it("uses nearest-rank", () => {
    const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(v, 50)).toBe(5);
    expect(percentile(v, 95)).toBe(10);
    expect(percentile(v, 100)).toBe(10);
  });
});

describe("summarizeIpc", () => {
  it("groups by command and sorts by p95 descending", () => {
    const rows = summarizeIpc([
      { name: "a", ms: 1, at: 0 },
      { name: "b", ms: 50, at: 0 },
      { name: "a", ms: 3, at: 0 },
    ]);
    expect(rows.map((r) => r.name)).toEqual(["b", "a"]);
    expect(rows[1]).toMatchObject({ count: 2, max: 3 });
  });
});

describe("PerfRecorder.wrapInvoke", () => {
  it("records timing and passes the result through", async () => {
    let t = 0;
    const rec = new PerfRecorder(() => t);
    const invoke = rec.wrapInvoke(async (cmd: string, args?: unknown) => {
      t += 42;
      return `${cmd}:${JSON.stringify(args)}`;
    });
    await expect(invoke("git_status", { a: 1 })).resolves.toBe('git_status:{"a":1}');
    expect(rec.ipc).toHaveLength(1);
    expect(rec.ipc[0]).toMatchObject({ name: "git_status", ms: 42 });
  });

  it("records timing and rethrows when the command fails", async () => {
    let t = 0;
    const rec = new PerfRecorder(() => t);
    const invoke = rec.wrapInvoke(async (_cmd: string) => {
      t += 7;
      throw new Error("boom");
    });
    await expect(invoke("run_shell")).rejects.toThrow("boom");
    expect(rec.ipc[0]).toMatchObject({ name: "run_shell", ms: 7 });
  });

  it("attributes a stall to in-flight and just-finished commands", async () => {
    let t = 0;
    const rec = new PerfRecorder(() => t);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const invoke = rec.wrapInvoke(async (_cmd: string) => {
      await gate;
    });
    const pending = invoke("grep_workspace");
    rec.recordStall(300, 300);
    expect(rec.stalls[0].suspects).toContain("grep_workspace");

    t = 400;
    release();
    await pending;
    rec.recordStall(150, 450);
    expect(rec.stalls[1].suspects).toContain("grep_workspace");
  });

  it("caps stored samples", () => {
    const rec = new PerfRecorder(() => 0);
    for (let i = 0; i < 6000; i++) rec.recordIpc("x", 1);
    expect(rec.ipc.length).toBe(5000);
  });

  it("report lists commands and stalls", () => {
    const rec = new PerfRecorder(() => 0);
    rec.recordIpc("git_status", 120);
    rec.recordStall(250, 1000);
    const text = rec.report();
    expect(text).toContain("| git_status | 1 | 120 | 120 | 120 |");
    expect(text).toContain("stalls > 100 ms: 1");
  });
});
