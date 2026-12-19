import { MAX_INPUT_BYTES } from "./queue.ts";

/** Session-only history, bounded by both entry count and UTF-8 payload bytes. */
export class PromptHistory {
  private entries: { text: string; bytes: number }[] = [];
  private bytes = 0;
  private index = -1;
  private draft = "";

  constructor(
    private readonly maxEntries = 200,
    private readonly maxBytes = MAX_INPUT_BYTES,
  ) {}

  add(text: string): void {
    if (!text.trim()) return;
    this.index = -1;
    const bytes = Buffer.byteLength(text);
    if (bytes > this.maxBytes) return;
    this.entries = this.entries.filter((entry) => {
      if (entry.text !== text) return true;
      this.bytes -= entry.bytes;
      return false;
    });
    this.entries.push({ text, bytes });
    this.bytes += bytes;
    while (
      this.entries.length > this.maxEntries ||
      this.bytes > this.maxBytes
    ) {
      this.bytes -= this.entries.shift()!.bytes;
    }
  }

  browse(previous: boolean, current: string): string | undefined {
    if (!this.entries.length) return undefined;
    if (this.index < 0) {
      if (!previous) return undefined;
      this.draft = current;
      this.index = this.entries.length - 1;
    } else this.index += previous ? -1 : 1;
    this.index = Math.max(0, this.index);
    if (this.index >= this.entries.length) {
      this.index = -1;
      return this.draft;
    }
    return this.entries[this.index]!.text;
  }
}
