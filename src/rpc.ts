import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { decodeMultiStream, encode } from "@msgpack/msgpack";
import { MAX_INPUT_BYTES } from "./queue.ts";

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** A narrow MessagePack-RPC transport. Never touches the parent's terminal. */
export class RpcClient {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private stopped = false;
  private failure?: Error;
  private writes: Promise<void> = Promise.resolve();
  private stderr = "";
  onNotification: (method: string, args: unknown[]) => void = () => {};
  onFailure: (error: Error) => void = () => {};

  constructor(private readonly timeoutMs = 5000) {}

  start(
    executable: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): void {
    if (this.child) throw new Error("Neovim already started");
    const child = spawn(executable, args, { cwd, env, stdio: "pipe" });
    this.child = child;
    child.stderr.on("data", (data: Buffer) => {
      this.stderr = (this.stderr + data.toString("utf8")).slice(-8192);
    });
    child.on("error", (error) => this.fail(error));
    child.stdin.on("error", (error) => this.fail(error));
    child.on("exit", (code, signal) => {
      if (!this.stopped)
        this.fail(
          new Error(`Neovim exited (${signal ?? code}). ${this.stderr}`),
        );
    });
    void this.read(child).catch((error: unknown) => this.fail(asError(error)));
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  request<T = unknown>(method: string, args: unknown[] = []): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.stopped || !this.child)
      return Promise.reject(new Error("Neovim is not running"));
    if (this.pending.size >= 256)
      return Promise.reject(new Error("Too many pending Neovim requests"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`Neovim RPC timed out: ${method}`);
        reject(error);
        this.fail(error);
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.writes = this.writes
        .then(async () => {
          if (this.failure || this.stopped)
            throw this.failure ?? new Error("Neovim stopped");
          if (!this.child!.stdin.write(encode([0, id, method, args]))) {
            const stream = this.child!.stdin;
            const controller = new AbortController();
            const closed = () => controller.abort();
            stream.once("close", closed);
            if (stream.destroyed) controller.abort();
            try {
              await once(stream, "drain", { signal: controller.signal });
            } finally {
              stream.off("close", closed);
            }
          }
        })
        .catch((error: unknown) => this.fail(asError(error)));
    });
  }

  private async read(child: ChildProcessWithoutNullStreams): Promise<void> {
    for await (const packet of decodeMultiStream<undefined>(child.stdout, {
      maxStrLength: 16 * 1024 * 1024,
      maxBinLength: 16 * 1024 * 1024,
      maxArrayLength: MAX_INPUT_BYTES + 1, // A newline-only 2 MiB paste has this many lines.
      maxMapLength: 65536,
    })) {
      if (!Array.isArray(packet))
        throw new Error("Malformed Neovim RPC record");
      if (packet[0] === 1) {
        if (
          packet.length !== 4 ||
          !Number.isSafeInteger(packet[1]) ||
          packet[1] < 1
        )
          throw new Error("Malformed Neovim RPC response");
        const pending = this.pending.get(packet[1] as number);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(packet[1] as number);
        if (packet[2] !== null)
          pending.reject(new Error(`Neovim: ${JSON.stringify(packet[2])}`));
        else pending.resolve(packet[3]);
      } else if (
        packet[0] === 2 &&
        packet.length === 3 &&
        typeof packet[1] === "string" &&
        Array.isArray(packet[2])
      ) {
        this.onNotification(packet[1], packet[2]);
      } else if (packet[0] === 0) {
        throw new Error(
          "Unexpected Neovim request (only notifications are supported)",
        );
      } else throw new Error("Malformed Neovim RPC record");
    }
    if (!this.stopped && !this.failure)
      throw new Error("Neovim RPC stream ended");
  }

  private fail(error: Error): void {
    if (this.failure || this.stopped) return;
    this.failure = error;
    this.rejectAll(error);
    this.onFailure(error);
    this.child?.kill("SIGTERM");
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.rejectAll(new Error("Neovim closed"));
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.stdin.end();
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
    killTimer.unref();
    await exited;
    clearTimeout(killTimer);
  }
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
