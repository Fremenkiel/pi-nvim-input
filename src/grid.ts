export interface Cell {
  readonly text: string;
  readonly highlight: number;
}
interface Highlight {
  readonly foreground?: number;
  readonly background?: number;
  readonly special?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly undercurl?: boolean;
  readonly reverse?: boolean;
  readonly strikethrough?: boolean;
}
export interface Frame {
  readonly rows: readonly (readonly Cell[])[];
  readonly cursor: readonly [number, number];
  readonly highlights: ReadonlyMap<number, Highlight>;
  readonly mode: string;
}
const BLANK: Cell = Object.freeze({ text: " ", highlight: 0 });
const blank = (): Cell => BLANK;

/** Single-grid model; incomplete redraw batches are never exposed to the renderer. */
export class GridModel {
  private rows: Cell[][] = [];
  private cursor: [number, number] = [0, 0];
  private highlights = new Map<number, Highlight>();
  private mode = "normal";
  frame: Frame = {
    rows: [],
    cursor: [0, 0],
    highlights: new Map(),
    mode: "normal",
  };
  revision = 0;

  /** Clone only a row that is still shared with the last published frame. */
  private writableRow(index: number): Cell[] | undefined {
    const row = this.rows[index];
    if (!row) return undefined;
    if (row === this.frame.rows[index]) return (this.rows[index] = row.slice());
    return row;
  }

  apply(events: unknown[]): boolean {
    let flushed = false;
    for (const raw of events) {
      if (!Array.isArray(raw)) continue;
      const [name, ...calls] = raw;
      for (const rawArgs of calls) {
        if (!Array.isArray(rawArgs)) continue;
        const a = rawArgs as unknown[];
        switch (name) {
          case "grid_resize": {
            if (a[0] !== 1) break;
            const width = Math.min(1000, Math.max(1, a[1] as number));
            const height = Math.min(300, Math.max(1, a[2] as number));
            this.rows = Array.from({ length: height }, (_, r) =>
              Array.from(
                { length: width },
                (_, c) => this.rows[r]?.[c] ?? blank(),
              ),
            );
            break;
          }
          case "grid_clear":
            if (a[0] === 1) this.rows = this.rows.map((row) => row.map(blank));
            break;
          case "grid_line": {
            if (a[0] !== 1) break;
            const row = this.writableRow(a[1] as number);
            if (!row) break;
            let col = a[2] as number;
            let highlight = 0;
            for (const entry of a[3] as [string, number?, number?][]) {
              if (entry[1] !== undefined) highlight = entry[1];
              const repeats = Math.min(entry[2] ?? 1, row.length);
              const cell = { text: safeText(entry[0]), highlight };
              for (let i = 0; i < repeats && col < row.length; i++, col++) {
                row[col] = cell;
              }
            }
            break;
          }
          case "grid_scroll": {
            if (a[0] !== 1) break;
            const [, top, bottom, left, right, vertical, horizontal] =
              a as number[];
            const old = this.rows.slice();
            for (let r = top!; r < bottom!; r++) {
              if (this.rows[r]) this.rows[r] = this.rows[r]!.slice();
              for (let c = left!; c < right!; c++) {
                if (!this.rows[r] || c >= this.rows[r]!.length) continue;
                const sr = r + vertical!,
                  sc = c + horizontal!;
                this.rows[r]![c] =
                  sr >= top! && sr < bottom! && sc >= left! && sc < right!
                    ? (old[sr]?.[sc] ?? blank())
                    : blank();
              }
            }
            break;
          }
          case "grid_cursor_goto":
            if (a[0] === 1) this.cursor = [a[1] as number, a[2] as number];
            break;
          case "hl_attr_define":
            if (this.highlights === this.frame.highlights)
              this.highlights = new Map(this.highlights);
            this.highlights.set(a[0] as number, a[1] as Highlight);
            break;
          case "mode_change":
            this.mode = String(a[0]);
            break;
          case "flush":
            this.frame = {
              rows: this.rows.slice(),
              cursor: [...this.cursor],
              highlights: this.highlights,
              mode: this.mode,
            };
            this.revision++;
            flushed = true;
            break;
        }
      }
    }
    return flushed;
  }
}

/** Strip terminal controls even if a hostile buffer or plugin puts them in a grid cell. */
export function safeText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "�");
}

function rgb(code: number, value: number): string {
  return `\x1b[${code};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m`;
}
function style(hl: Highlight | undefined): string {
  if (!hl) return "";
  let out = "";
  if (hl.foreground !== undefined && hl.foreground >= 0)
    out += rgb(38, hl.foreground);
  if (hl.background !== undefined && hl.background >= 0)
    out += rgb(48, hl.background);
  if (hl.bold) out += "\x1b[1m";
  if (hl.italic) out += "\x1b[3m";
  if (hl.underline || hl.undercurl) out += "\x1b[4m";
  if (hl.reverse) out += "\x1b[7m";
  if (hl.strikethrough) out += "\x1b[9m";
  return out;
}

const styleCache = new WeakMap<
  ReadonlyMap<number, Highlight>,
  Map<number, string>
>();
function cachedStyle(
  highlights: ReadonlyMap<number, Highlight>,
  id: number,
): string {
  let cache = styleCache.get(highlights);
  if (!cache) {
    cache = new Map();
    styleCache.set(highlights, cache);
  }
  let value = cache.get(id);
  if (value === undefined) {
    value = style(highlights.get(id));
    cache.set(id, value);
  }
  return value;
}

interface RenderedRow {
  width: number;
  cursorCol: number;
  marker: string;
  fakeCursor: (text: string) => string;
  highlights: ReadonlyMap<number, Highlight>;
  output: string;
}
// One entry per immutable row; obsolete frames and their caches can be collected.
const rowCache = new WeakMap<readonly Cell[], RenderedRow>();
const EMPTY_ROW: readonly Cell[] = [];

export function renderFrame(
  frame: Frame,
  width: number,
  height: number,
  focused: boolean,
  cursorMarker: string,
  fakeCursor: (text: string) => string,
): string[] {
  const [cursorRow, cursorCol] = frame.cursor;
  return Array.from({ length: height }, (_, r) => {
    const row = frame.rows[r] ?? EMPTY_ROW;
    const effectiveCursor = focused && r === cursorRow ? cursorCol : -1;
    const cached = rowCache.get(row);
    if (
      cached &&
      cached.width === width &&
      cached.cursorCol === effectiveCursor &&
      cached.marker === cursorMarker &&
      cached.fakeCursor === fakeCursor &&
      cached.highlights === frame.highlights
    )
      return cached.output;
    let output = "",
      active = -1;
    for (let c = 0; c < width; c++) {
      const cell = row[c] ?? blank();
      if (cell.text === "") continue; // continuation cell of a wide glyph
      if (active !== cell.highlight) {
        active = cell.highlight;
        output += "\x1b[0m" + cachedStyle(frame.highlights, active);
      }
      // Do not emit half a wide glyph while an asynchronous resize is in flight.
      const text = c === width - 1 && row[c + 1]?.text === "" ? " " : cell.text;
      if (
        focused &&
        r === cursorRow &&
        (c === cursorCol || (row[c + 1]?.text === "" && c + 1 === cursorCol))
      ) {
        output +=
          cursorMarker +
          fakeCursor(text || " ") +
          "\x1b[0m" +
          cachedStyle(frame.highlights, active);
      } else output += text;
    }
    output += "\x1b[0m";
    rowCache.set(row, {
      width,
      cursorCol: effectiveCursor,
      marker: cursorMarker,
      fakeCursor,
      highlights: frame.highlights,
      output,
    });
    return output;
  });
}
