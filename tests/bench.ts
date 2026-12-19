/** Informational benchmark; no timing thresholds in correctness tests. */
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { NvimInputEditor } from "../src/editor.ts";
import { defaults } from "../src/config.ts";

const samples = Number(process.env.PI_NVIM_BENCH_SAMPLES ?? 10);
if (!Number.isInteger(samples) || samples < 1 || samples > 1000)
  throw new Error("PI_NVIM_BENCH_SAMPLES must be between 1 and 1000");
const warnings: string[] = [];
let failure: Error | undefined;
const editor = new NvimInputEditor(
  {
    terminal: { rows: 40, columns: 120 },
    requestRender() {},
  } as unknown as TUI,
  { borderColor: (text: string) => text, selectList: {} } as EditorTheme,
  { matches: () => false } as unknown as KeybindingsManager,
  defaults,
  process.cwd(),
  (message) => warnings.push(message),
  (_editor, error) => {
    failure = error;
  },
);
const lag = monitorEventLoopDelay({ resolution: 10 });
const percentile = (values: number[], fraction: number) => {
  const sorted = values.slice().sort((a, b) => a - b);
  return Number(
    sorted[
      Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))
    ]!.toFixed(3),
  );
};
async function until(predicate: () => boolean) {
  const end = Date.now() + 10000;
  while (!predicate()) {
    if (failure) throw failure;
    if (Date.now() > end) throw new Error("Benchmark startup/update timed out");
    await delay(1);
  }
}
try {
  await until(() => editor.engine.ready);
  editor.render(120);
  await editor.engine.input("i");
  console.log(
    "Edit milliseconds: paste/delete + snapshot + forced redraw + render. Cached-render microseconds simulate transcript updates.",
  );
  for (const [name, text] of [
    ["small", "a short prompt"],
    ["large single line", "x".repeat(256 * 1024)],
    ["10,000 lines", ("x".repeat(79) + "\n").repeat(10000)],
  ] as const) {
    editor.setText(text);
    await until(() => editor.engine.text === text);
    await editor.engine.snapshot();
    await editor.engine.rpc.request("nvim_command", ["redraw"]);
    editor.render(120);
    const heapBefore = process.memoryUsage().heapUsed;
    lag.reset();
    lag.enable();
    const edits: number[] = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      await editor.engine.paste("x");
      await editor.engine.input("<BS>");
      await editor.engine.snapshot();
      await editor.engine.rpc.request("nvim_command", ["redraw"]);
      editor.render(120);
      edits.push(performance.now() - start);
    }
    const cached: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      editor.render(120);
      cached.push((performance.now() - start) * 1000);
    }
    lag.disable();
    console.log(
      JSON.stringify({
        workload: name,
        bytes: Buffer.byteLength(text),
        samples,
        editRenderMs: {
          p50: percentile(edits, 0.5),
          p95: percentile(edits, 0.95),
        },
        cachedRenderUs: {
          p50: percentile(cached, 0.5),
          p95: percentile(cached, 0.95),
        },
        eventLoopDelayP95Ms: lag.count
          ? Number((lag.percentile(95) / 1e6).toFixed(3))
          : null,
        heapDeltaMiB: Number(
          ((process.memoryUsage().heapUsed - heapBefore) / 1024 ** 2).toFixed(
            3,
          ),
        ),
      }),
    );
  }
  if (failure) throw failure;
  if (warnings.length) throw new Error(warnings.join("\n"));
} finally {
  lag.disable();
  await editor.dispose();
}
