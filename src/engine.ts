import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient, asError } from "./rpc.ts";
import { notification, type Action, type Snapshot } from "./protocol.ts";
import { OperationQueue, linesBytes } from "./queue.ts";
import { inputChunks } from "./text.ts";
import { setTimeout as delay } from "node:timers/promises";
export type { Snapshot } from "./protocol.ts";

interface ActionWaiter {
  resolve(snapshot: Snapshot): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Serializes transport operations; mapped sentinels order actions with actual Vim input. */
export class NvimEngine {
  readonly rpc: RpcClient;
  private bufferLines = [""];
  private cachedText: string | undefined = "";
  get lines(): readonly string[] {
    return this.bufferLines;
  }
  cursor: [number, number] = [1, 0];
  generation = 0;
  private optimisticGeneration?: number;
  ready = false;
  version = "";
  onChange: () => void = () => {};
  onRedraw: (events: unknown[]) => void = () => {};
  onSubmit: (text: string, followUp: boolean) => void = () => {};
  onAbort: () => void = () => {};
  onFailure: (error: Error) => void = () => {};
  private root?: string;
  private starting?: Promise<void>;
  private closed = false;
  private closing?: Promise<void>;
  private failed = false;
  private readonly queue = new OperationQueue();
  private pendingResize?: {
    width: number;
    height: number;
    result: Promise<void>;
  };
  private actionId = 0;
  private actions = new Map<number, ActionWaiter>();

  constructor(
    private readonly cwd: string,
    private readonly executable = "nvim",
    private readonly timeoutMs = 5000,
  ) {
    this.rpc = new RpcClient(timeoutMs);
    this.rpc.onNotification = (method, args) => this.notification(method, args);
    this.rpc.onFailure = (error) => this.fail(error);
  }

  start(width = 80, height = 6): Promise<void> {
    if (this.closed)
      return Promise.reject(new Error("Neovim editor is closed"));
    return (this.starting ??= this.startEditor(width, height));
  }

  private async startEditor(width: number, height: number): Promise<void> {
    this.root = await mkdtemp(join(tmpdir(), "pi-nvim-input-"));
    if (this.closed) {
      await rm(this.root, { recursive: true, force: true });
      return;
    }
    const env = { ...process.env };
    for (const key of [
      "VIMINIT",
      "EXINIT",
      "GVIMINIT",
      "MYVIMRC",
      "NVIM",
      "NVIM_LISTEN_ADDRESS",
      "VIM",
    ])
      delete env[key];
    Object.assign(env, {
      NVIM_APPNAME: "pi-nvim-input",
      XDG_CONFIG_HOME: join(this.root, "config"),
      XDG_DATA_HOME: join(this.root, "data"),
      XDG_STATE_HOME: join(this.root, "state"),
      XDG_CACHE_HOME: join(this.root, "cache"),
    });
    try {
      this.rpc.start(
        this.executable,
        ["--embed", "-u", "NONE", "-i", "NONE", "--noplugin", "-n"],
        this.cwd,
        env,
      );
      const [channel, info] =
        await this.rpc.request<
          [number, { version: { major: number; minor: number; patch: number } }]
        >("nvim_get_api_info");
      const v = info.version;
      if (v.major === 0 && v.minor < 10)
        throw new Error("Neovim 0.10 or later is required");
      this.version = `${v.major}.${v.minor}.${v.patch}`;
      await this.rpc.request("nvim_ui_attach", [
        Math.max(1, Math.min(1000, width)),
        Math.max(2, Math.min(30, height)),
        { rgb: true, ext_linegrid: true },
      ]);
      const source = await readFile(
        new URL("../nvim/init.lua", import.meta.url),
        "utf8",
      );
      await this.rpc.request("nvim_exec_lua", [source, [channel]]);
      if (!this.closed && !this.failed) this.ready = true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  get text(): string {
    return (this.cachedText ??= this.bufferLines.join("\n"));
  }

  private changed(lines?: string[]): void {
    if (lines) this.bufferLines = lines;
    this.cachedText = undefined;
    this.onChange();
  }

  input(keys: string): Promise<void> {
    return this.enqueue(() => this.sendKeys(keys), Buffer.byteLength(keys));
  }

  replace(text: string): Promise<Snapshot> {
    text = text.replace(/\r\n?/g, "\n");
    let generation = 0;
    return this.enqueue(
      () => this.action({ kind: "replace", text, generation }),
      Buffer.byteLength(text),
      () => {
        generation = ++this.generation;
        this.optimisticGeneration = generation;
        this.changed(text.split("\n")); // Pi's setText contract is synchronous.
      },
    );
  }

  paste(text: string): Promise<Snapshot> {
    text = text.replace(/\r\n?/g, "\n");
    return this.enqueue(
      () => this.action({ kind: "paste", text }),
      Buffer.byteLength(text),
    );
  }

  snapshot(): Promise<Snapshot> {
    return this.enqueue(() => this.action({ kind: "snapshot" }));
  }
  submit(followUp = false): Promise<Snapshot> {
    return this.enqueue(() => this.action({ kind: "submit", followUp }));
  }

  apply(lines: string[], cursor: [number, number]): Promise<Snapshot> {
    let generation = 0;
    return this.enqueue(
      () => this.action({ kind: "apply", lines, cursor, generation }),
      linesBytes(lines),
      () => {
        lines = lines.slice();
        cursor = [...cursor];
        generation = ++this.generation;
        this.optimisticGeneration = generation;
        this.changed(lines);
      },
    );
  }

  resize(width: number, height: number): Promise<void> {
    if (this.pendingResize) {
      this.pendingResize.width = width;
      this.pendingResize.height = height;
      return this.pendingResize.result;
    }
    const resize = { width, height, result: Promise.resolve() };
    this.pendingResize = resize;
    resize.result = this.enqueue(async () => {
      this.pendingResize = undefined;
      await this.rpc.request("nvim_ui_try_resize", [
        Math.max(1, Math.min(1000, resize.width)),
        Math.max(2, Math.min(30, resize.height)),
      ]);
    });
    void resize.result.catch(() => {
      if (this.pendingResize === resize) this.pendingResize = undefined;
    });
    return resize.result;
  }

  private enqueue<T>(
    operation: () => Promise<T>,
    bytes = 0,
    onAdmit?: () => void,
  ): Promise<T> {
    if (this.closed || this.failed)
      return Promise.reject(new Error("Neovim editor is closed"));
    return this.queue.enqueue(operation, bytes, onAdmit);
  }

  private async sendKeys(keys: string): Promise<void> {
    let deadline = Date.now() + this.timeoutMs;
    let sentChunk = false;
    for (const chunk of inputChunks(keys)) {
      // Let Neovim's input loop run between bulk chunks instead of flooding its
      // fast-RPC queue. Single-key interactive input never pays this delay.
      if (sentChunk) await delay(1);
      sentChunk = true;
      let remaining = Buffer.from(chunk);
      while (remaining.length) {
        if (this.closed || this.failed)
          throw new Error("Neovim editor is closed");
        const accepted = await this.rpc.request<number>("nvim_input", [
          // Neovim accepts MessagePack binary strings. Keep the exact bytes if
          // it acknowledges only part of a UTF-8 character.
          remaining,
        ]);
        if (
          !Number.isInteger(accepted) ||
          accepted < 0 ||
          accepted > remaining.length
        ) {
          const error = new Error("Invalid Neovim input acknowledgement");
          this.fail(error);
          throw error;
        }
        if (accepted === 0) {
          if (Date.now() >= deadline) {
            const error = new Error("Neovim input backpressure timed out");
            this.fail(error);
            throw error;
          }
          await delay(1);
          continue;
        }
        remaining = remaining.subarray(accepted);
        deadline = Date.now() + this.timeoutMs;
      }
    }
  }

  private async action(action: Action): Promise<Snapshot> {
    const id = ++this.actionId;
    const result = new Promise<Snapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.actions.delete(id);
        const error = new Error(
          "Neovim input barrier timed out (possibly an unfinished motion or blocking command)",
        );
        reject(error);
        this.fail(error);
      }, this.timeoutMs);
      this.actions.set(id, { resolve, reject, timer });
    });
    // Attach rejection handling before transport work to avoid transient unhandled rejections.
    void result.catch(() => {});
    try {
      await this.rpc.request("nvim_exec_lua", [
        "return _G.pi_input.prepare(...)",
        [{ ...action, id }],
      ]);
      await this.sendKeys("<F35>");
      return await result;
    } catch (error) {
      const waiter = this.actions.get(id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.actions.delete(id);
        waiter.reject(asError(error));
      }
      if (action.kind === "replace" || action.kind === "apply")
        this.fail(asError(error));
      throw error;
    }
  }

  private notification(method: string, args: unknown[]): void {
    if (this.closed || this.failed) return;
    if (method === "redraw") this.onRedraw(args);
    else if (method === "pi_input_lines") {
      const [generation, first, oldLast, lines] = notification(method, args);
      if (
        generation !== this.generation ||
        generation === this.optimisticGeneration
      )
        return;
      if (first > this.bufferLines.length || oldLast > this.bufferLines.length)
        throw new Error("Neovim line update is out of bounds");
      // Keep ordinary edits in-place, but never spread an unbounded line array.
      let next = this.bufferLines;
      if (first === 0 && oldLast === next.length) next = lines;
      else if (lines.length <= 4096)
        next.splice(first, oldLast - first, ...lines);
      else next = next.slice(0, first).concat(lines, next.slice(oldLast));
      this.changed(next.length ? next : [""]);
    } else if (method === "pi_input_result") {
      const [id, ok, value] = notification(method, args);
      const waiter = this.actions.get(id);
      if (!waiter) return;
      this.actions.delete(id);
      clearTimeout(waiter.timer);
      if (!ok) waiter.reject(new Error(String(value)));
      else {
        const state = value as Snapshot;
        if (state.generation === this.generation) {
          this.optimisticGeneration = undefined;
          this.cursor = state.cursor;
          // Buffer notifications precede the barrier result on this channel.
          // The result confirms them; avoid a second full-draft join/notification.
          if (
            this.bufferLines.length !== state.lines.length ||
            this.bufferLines.some((line, i) => line !== state.lines[i])
          )
            this.changed(state.lines);
        }
        waiter.resolve(state);
      }
    } else if (method === "pi_input_cursor") {
      const [generation, cursor] = notification(method, args);
      if (generation === this.generation) this.cursor = cursor;
    } else if (method === "pi_input_submit") {
      this.onSubmit(...notification(method, args));
    } else if (method === "pi_input_abort") {
      notification(method, args);
      this.onAbort();
    } else if (method === "pi_input_failure")
      this.fail(new Error(notification(method, args)[0]));
  }

  private fail(error: Error): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    for (const waiter of this.actions.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.actions.clear();
    this.onFailure(error);
    void this.close().catch(() => {});
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.ready = false;
    this.queue.close();
    for (const waiter of this.actions.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Editor closed"));
    }
    this.actions.clear();
    this.closing = (async () => {
      await this.rpc.close();
      if (this.root) await rm(this.root, { recursive: true, force: true });
    })();
    return this.closing;
  }
}
