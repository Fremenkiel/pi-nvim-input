import test from "node:test";
import assert from "node:assert/strict";
import { GridModel, renderFrame, safeText } from "../src/grid.ts";
import { InputDecoder, translateKey } from "../src/input.ts";
import { inputChunks } from "../src/text.ts";
import { MAX_INPUT_BYTES } from "../src/queue.ts";
import { validateConfig } from "../src/config.ts";

test("single-grid model publishes only on flush and scrolls correct direction", () => {
  const grid = new GridModel();
  grid.apply([
    ["grid_resize", [1, 4, 3]],
    ["grid_line", [1, 0, 0, [["a", 0, 4]], false]],
    ["flush", []],
  ]);
  assert.equal(grid.frame.rows[0]!.map((c) => c.text).join(""), "aaaa");
  grid.apply([["grid_line", [1, 0, 0, [["b", 0, 4]], false]]]);
  assert.equal(grid.frame.rows[0]!.map((c) => c.text).join(""), "aaaa");
  grid.apply([
    ["grid_line", [1, 1, 0, [["c", 0, 4]], false]],
    ["grid_scroll", [1, 0, 3, 0, 4, 1, 0]],
    ["flush", []],
  ]);
  assert.equal(grid.frame.rows[0]!.map((c) => c.text).join(""), "cccc");
});

test("wide glyphs, repeated highlight cells, cursor and terminal-control sanitization", () => {
  const grid = new GridModel();
  grid.apply([
    ["grid_resize", [1, 4, 2]],
    ["hl_attr_define", [1, { bold: true }, {}, []]],
    ["grid_line", [1, 0, 0, [["你", 1], [""], ["x", 0], ["\x1b"]], false]],
    ["grid_cursor_goto", [1, 0, 0]],
    ["flush", []],
  ]);
  const rows = renderFrame(
    grid.frame,
    4,
    2,
    true,
    "CURSOR",
    (text) => `[${text}]`,
  );
  assert.match(rows[0]!, /CURSOR\[你\]/);
  assert.ok(rows[0]!.includes("x�"));
  assert.equal(safeText("a\x1b]52;evil\x07"), "a�]52;evil�");
});

test("key decoder: native controls, arrows, literal <, Unicode and Kitty input", () => {
  assert.equal(translateKey("\x1b"), "<Esc>");
  assert.equal(translateKey("\r"), "<CR>");
  assert.equal(translateKey("\x12"), "<C-r>");
  assert.equal(translateKey("\x16"), "<C-v>");
  assert.equal(translateKey("\x1b[A"), "<Up>");
  assert.equal(translateKey("<"), "<lt>");
  assert.equal(translateKey("你好"), "你好");
  assert.equal(translateKey("\x1b[97u"), "a");
  assert.equal(translateKey("\x1b[97;5u"), "<C-a>");
  assert.equal(translateKey("\x1b[97;1:3u"), undefined);
  assert.equal(translateKey("\x1b[99999z"), undefined);
});

test("bracketed paste can be chunked and never interprets embedded keys", () => {
  const decoder = new InputDecoder();
  assert.deepEqual(decoder.decode("\x1b[200~<Esc>\n"), []);
  assert.equal(decoder.pasting, true);
  assert.deepEqual(decoder.decode("\x03hello\x1b[201~"), [
    { kind: "paste", text: "<Esc>\n\x03hello" },
  ]);
  assert.equal(decoder.pasting, false);
});

test("configuration rejects unknown options, invalid dimensions, and duplicate keys", () => {
  assert.throws(() => validateConfig({ maxRows: 100 }));
  assert.throws(() => validateConfig({ minRows: 8, maxRows: 4 }));
  assert.throws(() => validateConfig({ mystery: true }));
  assert.throws(() => validateConfig({ keys: { submit: "escape" } }));
  assert.throws(
    () => validateConfig({ keys: { submit: "ctrl+ctrl+s" } }),
    /Repeated modifier/,
  );
  assert.throws(() => validateConfig({ keys: { submit: "alt+ctrl+c" } }));
  assert.equal(validateConfig({ maxRows: 8 }).maxRows, 8);
});

test("chunking bounds RPC payloads without splitting Unicode or Vim notation", () => {
  const text = "👋你好<lt><C-S-Left>".repeat(500);
  const chunks = [...inputChunks(text, 128)];
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk) <= 128));
  assert.ok(
    chunks.every((chunk) => !chunk.includes("�") && !/<[^>]*$/.test(chunk)),
  );
  assert.equal([...inputChunks("<".repeat(10000))].join(""), "<".repeat(10000));
});

test("paste supports tiny chunks, split terminators, and multiple events without recursion", () => {
  const decoder = new InputDecoder();
  decoder.decode("\x1b[200~");
  const text = "👋abc".repeat(3000);
  for (const character of text) assert.deepEqual(decoder.decode(character), []);
  assert.deepEqual(decoder.decode("\x1b[20"), []);
  assert.deepEqual(decoder.decode("1~after"), [
    { kind: "paste", text },
    { kind: "keys", keys: "after" },
  ]);
  const many = "\x1b[200~a\x1b[201~".repeat(5000);
  assert.equal(decoder.decode(many).length, 5000);
});

test("paste budget counts only payload, including split delimiters at the exact limit", () => {
  const decoder = new InputDecoder();
  const text = "x".repeat(MAX_INPUT_BYTES);
  assert.deepEqual(decoder.decode("\x1b[200~" + text + "\x1b[20"), []);
  const result = decoder.decode("1~after");
  assert.equal(result[0]!.kind, "paste");
  assert.deepEqual(result, [
    { kind: "paste", text },
    { kind: "keys", keys: "after" },
  ]);
  assert.throws(() => decoder.decode("\x1b[200~" + text + "x"), /2 MiB/);
  assert.equal(decoder.pasting, false);
  assert.deepEqual(decoder.decode("ok"), [{ kind: "keys", keys: "ok" }]);
});

test("copy-on-write frames retain old rows/highlights and reuse unchanged rows", () => {
  const grid = new GridModel();
  grid.apply([
    ["grid_resize", [1, 4, 3]],
    ["grid_line", [1, 0, 0, [["a", 0, 4]]]],
    ["flush", []],
  ]);
  const first = grid.frame;
  grid.apply([["grid_line", [1, 0, 0, [["b", 0, 4]]]]]);
  assert.equal(first.rows[0]![0]!.text, "a");
  grid.apply([["flush", []]]);
  const second = grid.frame;
  assert.notEqual(first.rows[0], second.rows[0]);
  assert.equal(first.rows[1], second.rows[1]);
  assert.equal(first.highlights, second.highlights);
  grid.apply([
    ["hl_attr_define", [1, { bold: true }]],
    ["grid_scroll", [1, 0, 3, 0, 4, -1, 0]],
    ["flush", []],
  ]);
  assert.equal(second.rows[0]![0]!.text, "b");
  assert.equal(grid.frame.rows[1]![0]!.text, "b");
  assert.equal(second.highlights.has(1), false);
  assert.equal(grid.frame.highlights.has(1), true);
});

test("row cache responds to cursor, width, and highlight changes", () => {
  const grid = new GridModel();
  const fake = (text: string) => `[${text}]`;
  grid.apply([
    ["grid_resize", [1, 3, 2]],
    ["grid_line", [1, 0, 0, [["a", 1, 3]]]],
    ["flush", []],
  ]);
  const initial = renderFrame(grid.frame, 3, 2, true, "CURSOR", fake);
  assert.match(initial[0]!, /CURSOR\[a\]/);
  assert.deepEqual(
    renderFrame(grid.frame, 3, 2, true, "CURSOR", fake),
    initial,
  );
  grid.apply([
    ["grid_cursor_goto", [1, 1, 1]],
    ["hl_attr_define", [1, { bold: true }]],
    ["flush", []],
  ]);
  const changed = renderFrame(grid.frame, 2, 2, true, "CURSOR", fake);
  assert.ok(changed[0]!.includes("\x1b[1m"));
  assert.ok(!changed[0]!.includes("CURSOR"));
  assert.ok(changed[1]!.includes("CURSOR"));
  assert.ok(
    !renderFrame(grid.frame, 2, 2, false, "CURSOR", fake)
      .join("")
      .includes("CURSOR"),
  );
});
