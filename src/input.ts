import {
  decodePrintableKey,
  isKeyRelease,
  parseKey,
} from "@earendil-works/pi-tui";
import { MAX_INPUT_BYTES } from "./queue.ts";

export type EditorInput =
  { kind: "keys"; keys: string } | { kind: "paste"; text: string };
const START = "\x1b[200~",
  END = "\x1b[201~";
const special: Record<string, string> = {
  escape: "Esc",
  esc: "Esc",
  enter: "CR",
  return: "CR",
  tab: "Tab",
  space: "Space",
  backspace: "BS",
  delete: "Del",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageUp: "PageUp",
  pageDown: "PageDown",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
};

export function literalKeys(text: string): string {
  return text.replace(/</g, "<lt>").replace(/\r\n|\r|\n/g, "<CR>");
}

export function translateKey(data: string): string | undefined {
  if (isKeyRelease(data)) return undefined;
  const printable = decodePrintableKey(data);
  if (printable !== undefined) return literalKeys(printable);
  const parsed = parseKey(data);
  if (parsed) {
    const parts = parsed.split("+");
    const base = parts.pop()!;
    const modifiers = parts
      .map((p) => ({ ctrl: "C", alt: "M", shift: "S", super: "D" })[p])
      .filter(Boolean);
    const name =
      special[base] ??
      (/^f\d+$/.test(base) ? base.toUpperCase() : base === "<" ? "lt" : base);
    if (!modifiers.length && !special[base] && !/^f\d+$/.test(base))
      return literalKeys(base);
    return `<${[...modifiers, name].join("-")}>`;
  }
  // Pi normally delivers one parsed sequence, but printable bursts can be grouped.
  if (!/[\x00-\x1f\x7f-\x9f]/.test(data)) return literalKeys(data);
  // Never send an unrecognized terminal escape sequence as editable text.
  return undefined;
}

/** Incremental paste parsing: scan new input plus a tiny delimiter overlap only. */
export class InputDecoder {
  private paste?: { chunks: string[]; bytes: number; tail: string };
  get pasting(): boolean {
    return this.paste !== undefined;
  }

  private append(text: string): void {
    const paste = this.paste!;
    paste.bytes += Buffer.byteLength(text);
    if (paste.bytes > MAX_INPUT_BYTES) {
      this.paste = undefined;
      throw new Error("Paste exceeds the 2 MiB input limit");
    }
    if (!text) return;
    // Keep tiny terminal chunks from producing millions of array entries.
    const last = paste.chunks.length - 1;
    if (last >= 0 && paste.chunks[last]!.length + text.length <= 4096)
      paste.chunks[last] += text;
    else paste.chunks.push(text);
  }

  decode(data: string): EditorInput[] {
    const result: EditorInput[] = [];
    while (true) {
      if (this.paste) {
        const pending = this.paste.tail + data;
        const end = pending.indexOf(END);
        if (end < 0) {
          let split = Math.max(0, pending.length - END.length + 1);
          // Do not divide a surrogate pair between accounted chunks.
          const code = pending.charCodeAt(split);
          if (split > 0 && code >= 0xdc00 && code <= 0xdfff) split--;
          this.append(pending.slice(0, split));
          this.paste!.tail = pending.slice(split);
          let markerPrefix = 0;
          for (let n = 1; n < END.length; n++)
            if (this.paste!.tail.endsWith(END.slice(0, n))) markerPrefix = n;
          if (
            this.paste!.bytes +
              Buffer.byteLength(this.paste!.tail) -
              markerPrefix >
            MAX_INPUT_BYTES
          ) {
            this.paste = undefined;
            throw new Error("Paste exceeds the 2 MiB input limit");
          }
          return result;
        }
        this.append(pending.slice(0, end));
        const text = this.paste!.chunks.join("");
        this.paste = undefined;
        result.push({ kind: "paste", text });
        data = pending.slice(end + END.length);
        if (!data) return result;
        continue;
      }
      const start = data.indexOf(START);
      const ordinary = start < 0 ? data : data.slice(0, start);
      if (ordinary) {
        const keys = translateKey(ordinary);
        if (keys !== undefined) result.push({ kind: "keys", keys });
      }
      if (start < 0) return result;
      this.paste = { chunks: [], bytes: 0, tail: "" };
      data = data.slice(start + START.length);
    }
  }
}
