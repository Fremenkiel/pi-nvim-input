import test from "node:test";
import assert from "node:assert/strict";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  visibleWidth,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { NvimInputEditor } from "../src/editor.ts";
import { defaults } from "../src/config.ts";
import { MAX_INPUT_BYTES } from "../src/queue.ts";

async function until(
  predicate: () => boolean,
  message = "condition",
): Promise<void> {
  const end = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`Timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function editor(
  t: test.TestContext,
  insert = true,
): Promise<{ editor: NvimInputEditor; warnings: string[]; failures: Error[] }> {
  const warnings: string[] = [],
    failures: Error[] = [];
  const tui = {
    terminal: { rows: 40, columns: 80 },
    requestRender() {},
  } as unknown as TUI;
  const theme = {
    borderColor: (text: string) => text,
    selectList: {},
  } as EditorTheme;
  const editor = new NvimInputEditor(
    tui,
    theme,
    { matches: () => false } as unknown as KeybindingsManager,
    defaults,
    process.cwd(),
    (message) => warnings.push(message),
    (_editor, error) => failures.push(error),
  );
  t.after(() => editor.dispose());
  await until(() => editor.engine.ready || failures.length > 0, "startup");
  assert.deepEqual(failures, []);
  if (!insert) editor.handleInput("\x1b");
  const mode = insert ? "INSERT" : "NORMAL";
  await until(() => editor.render(80).join("\n").includes(mode));
  return { editor, warnings, failures };
}

test("Pi startup draft transfer keeps the editor in insert mode", async (t) => {
  const { editor: e } = await editor(t);
  e.setText("restored prompt");
  await until(() => e.engine.text === "restored prompt");
  assert.equal((await e.engine.snapshot()).mode, "i");
  await until(() => e.render(80).join("\n").includes("INSERT"));
  e.handleInput("\x1b");
  await until(() => e.render(80).join("\n").includes("NORMAL"));
});

test("Pi adapter: synchronous replacement, native modes, newline, send, then immediate next draft", async (t) => {
  const { editor: e, warnings } = await editor(t);
  e.setText("old");
  assert.equal(e.getText(), "old");
  await until(() => e.engine.text === "old");
  await e.engine.snapshot();
  e.handleInput("\x1b");
  e.handleInput("gg0dw");
  e.handleInput("i");
  e.handleInput("first");
  e.handleInput("\r");
  e.handleInput("second");
  const sent: string[] = [];
  e.onSubmit = (text) => {
    sent.push(text);
    e.setText(""); // Pi commonly clears synchronously in its handler.
  };
  e.handleInput("\x13");
  e.handleInput("next draft"); // A fresh prompt is in insert mode; replay after Pi's clear.
  await until(() => e.getText() === "next draft", "post-submit input");
  assert.deepEqual(sent, ["first\nsecond"]);
  assert.deepEqual(warnings, []);
});

test("Pi adapter: Escape never aborts; separate abort and native redo/visual block remain available", async (t) => {
  const { editor: e } = await editor(t);
  let aborted = 0;
  e.onEscape = () => aborted++;
  e.handleInput("\x1b");
  e.handleInput("\x1b");
  assert.equal(aborted, 0);
  e.handleInput("\x1b\x03");
  assert.equal(aborted, 1);
  e.handleInput("\x16");
  await until(() => e.render(80).join("\n").includes("VISUAL"));
});

test("Pi follow-up handler receives captured full draft despite atomic Neovim reset", async (t) => {
  const { editor: e } = await editor(t);
  let sent = "";
  e.actionHandlers.set("app.message.followUp", () => {
    sent = e.getExpandedText();
    e.setText("");
  });
  e.handleInput("one");
  e.handleInput("\r");
  e.handleInput("two");
  e.handleInput("\x1b\r");
  await until(() => sent !== "");
  assert.equal(sent, "one\ntwo");
});

test("history preserves unsent draft and adapter renders within width with IME cursor marker", async (t) => {
  const { editor: e } = await editor(t);
  e.focused = true;
  e.addToHistory("previous");
  e.handleInput("draft");
  await until(() => e.getText() === "draft");
  e.handleInput("\x1b[1;3A");
  await until(() => e.getText() === "previous");
  e.handleInput("\x1b[1;3B");
  await until(() => e.getText() === "draft");
  for (const width of [1, 2, 8, 24, 80]) {
    const rows = e.render(width);
    assert.ok(
      rows.every((row) => visibleWidth(row) <= width),
      `overflow at width ${width}`,
    );
  }
});

for (const command of ["PiSend", "w"]) {
  test(`native :${command} preserves already-buffered input for the next prompt`, async (t) => {
    const { editor: e, warnings } = await editor(t);
    const sent: string[] = [];
    e.onSubmit = (text) => {
      sent.push(text);
      e.setText("");
    };
    await e.engine.input(`first<CR>second<Esc>:${command}<CR>next draft`);
    await e.engine.snapshot();
    assert.deepEqual(sent, ["first\nsecond"]);
    assert.equal(e.getText(), "next draft");
    assert.deepEqual(warnings, []);
  });
}

test("Neovim crash preserves synchronized draft and reports one fallback", async (t) => {
  const { editor: e, failures } = await editor(t);
  e.handleInput("recover this draft");
  await until(() => e.getText() === "recover this draft");
  process.kill(e.engine.rpc.pid!, "SIGKILL");
  await until(() => failures.length > 0);
  assert.equal(failures.length, 1);
  assert.equal(e.getText(), "recover this draft");
  await e.dispose();
});

test("Tab completion uses Pi provider with UTF-8/UTF-16 cursor conversion", async (t) => {
  const { editor: e, warnings } = await editor(t);
  e.setAutocompleteProvider({
    async getSuggestions(lines, row, col) {
      assert.deepEqual(lines, ["👋 /st"]);
      assert.equal(row, 0);
      assert.equal(col, 6);
      return { prefix: "/st", items: [{ value: "/status", label: "/status" }] };
    },
    applyCompletion() {
      return { lines: ["👋 /status"], cursorLine: 0, cursorCol: 10 };
    },
  });
  e.handleInput("👋 /st");
  await until(() => e.getText() === "👋 /st");
  await until(() => e.render(80).join("\n").includes("INSERT"));
  e.handleInput("\t");
  await until(() => e.isShowingAutocomplete());
  e.handleInput("\r");
  await until(() => e.getText() === "👋 /status");
  assert.deepEqual(warnings, []);
});

test("overlapping paste actions retain exclusive ownership until all actions finish", async (t) => {
  const { editor: e, warnings } = await editor(t);
  const original = e.engine.paste.bind(e.engine);
  const releases: (() => void)[] = [];
  e.engine.paste = async (text) => {
    const state = await original(text);
    await new Promise<void>((resolve) => releases.push(resolve));
    return state;
  };
  e.handleInput("\x1b[200~a\x1b[201~\x1b[200~b\x1b[201~");
  e.handleInput("c");
  await until(() => releases.length === 1);
  assert.equal(e.getText(), "a");
  releases[0]!();
  await until(() => releases.length === 2);
  assert.equal(e.getText(), "ab");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    e.getText(),
    "ab",
    "Deferred input must not run while the second action is pending",
  );
  releases[1]!();
  await until(() => e.getText() === "abc");
  assert.deepEqual(warnings, []);
});

test("render cache survives ordinary input dispatch and line access is caller-owned", async (t) => {
  const { editor: e } = await editor(t);
  e.setText("first\nsecond");
  await until(() => e.engine.text === "first\nsecond");
  await e.engine.snapshot();
  const first = e.render(80);
  assert.equal(e.render(80), first);
  const lines = e.getLines();
  lines[0] = "mutated";
  assert.equal(e.getText(), "first\nsecond");
  assert.deepEqual(e.getLines(), ["first", "second"]);
  // Unknown escape sequences cause no edit or gratuitous cache invalidation.
  e.handleInput("\x1b[99999z");
  assert.equal(e.render(80), first);
});

test("oversized setText is rejected without replacing the synchronous draft", async (t) => {
  const { editor: e, warnings } = await editor(t);
  e.setText("keep");
  await until(() => e.engine.text === "keep");
  e.setText("x".repeat(MAX_INPUT_BYTES + 1));
  assert.equal(e.getText(), "keep");
  await until(() =>
    warnings.some((warning) => warning.includes("queue limit")),
  );
  assert.equal(e.engine.text, "keep");
});

test("slow completion results cannot overwrite later typing or replacements", async (t) => {
  const { editor: e } = await editor(t);
  let resolve!: (value: {
    prefix: string;
    items: { value: string; label: string }[];
  }) => void;
  let requested = false;
  e.setAutocompleteProvider({
    getSuggestions() {
      requested = true;
      return new Promise((done) => {
        resolve = done;
      });
    },
    applyCompletion() {
      throw new Error("Stale completion must not be applied");
    },
  });
  e.handleInput("hello");
  await until(() => e.getText() === "hello");
  e.handleInput("\t");
  await until(() => requested);
  e.setText("replacement");
  resolve({ prefix: "hello", items: [{ value: "hello!", label: "hello!" }] });
  await until(() => e.engine.text === "replacement");
  assert.equal(e.isShowingAutocomplete(), false);
  assert.equal(e.getText(), "replacement");
});

test("async delegated paste action keeps terminal input deferred until completion", async (t) => {
  const { editor: e, warnings } = await editor(t);
  let called = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  e.onPasteImage = async () => {
    called = true;
    await held;
  };
  e.handleInput("\x1b\x16");
  e.handleInput("after");
  await until(() => called);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(e.getText(), "");
  release();
  await until(() => e.getText() === "after");
  assert.deepEqual(warnings, []);
});
