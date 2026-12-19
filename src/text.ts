/** Bound RPC work without splitting a Unicode code point or ASCII Vim key notation. */
export function* inputChunks(keys: string, maxBytes = 1024): Generator<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 128)
    throw new Error(
      "Input chunk size must be an integer of at least 128 bytes",
    );
  let start = 0,
    bytes = 0;
  for (let i = 0; i < keys.length;) {
    let end = i + (keys.codePointAt(i)! > 0xffff ? 2 : 1);
    if (keys[i] === "<") {
      const close = keys.slice(i + 1, i + 64).indexOf(">");
      if (close >= 0 && /^[\x20-\x7e]+$/.test(keys.slice(i, i + close + 2)))
        end = i + close + 2;
    }
    const size = Buffer.byteLength(keys.slice(i, end));
    if (bytes + size > maxBytes && i > start) {
      yield keys.slice(start, i);
      start = i;
      bytes = 0;
    }
    bytes += size;
    i = end;
  }
  if (start < keys.length) yield keys.slice(start);
}

/** Neovim byte columns and Pi UTF-16 columns are both zero-based. */
export function byteToUtf16(line: string, byteCol: number): number {
  let bytes = 0,
    col = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > byteCol) break;
    bytes += size;
    col += character.length;
  }
  return col;
}

export function utf16ToByte(line: string, col: number): number {
  return Buffer.byteLength(line.slice(0, col));
}

/** Keeps derived metadata out of the render path. Returned lines are caller-owned. */
export class Draft {
  private value = "";
  private rows = [""];

  get text(): string {
    return this.value;
  }
  get lineCount(): number {
    return this.rows.length;
  }
  line(row: number): string {
    return this.rows[row] ?? "";
  }
  lines(): string[] {
    return this.rows.slice();
  }

  set(text: string, lines?: readonly string[]): boolean {
    if (text === this.value) return false;
    this.value = text;
    this.rows = lines ? Array.from(lines) : text.split("\n");
    return true;
  }
}
