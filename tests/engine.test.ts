import test from "node:test";
import assert from "node:assert/strict";
import { NvimEngine } from "../src/engine.ts";
import { GridModel } from "../src/grid.ts";
import { MAX_INPUT_BYTES } from "../src/queue.ts";

async function engine(t: test.TestContext, insert = true): Promise<NvimEngine> {
  const nvim = new NvimEngine(process.cwd());
  t.after(() => nvim.close());
  await nvim.start(60, 6);
  if (!insert) await nvim.input("<Esc>");
  return nvim;
}

test("starts and resets to insert mode, while replacements preserve the active mode", async (t) => {
  const nvim = await engine(t);
  assert.equal((await nvim.snapshot()).mode, "i");
  await nvim.replace("restored draft");
  assert.equal((await nvim.snapshot()).mode, "i");
  await nvim.input("<Esc>");
  await nvim.replace("replacement in normal mode");
  assert.equal((await nvim.snapshot()).mode, "n");
  await nvim.submit();
  assert.equal((await nvim.snapshot()).mode, "i");
  assert.equal(nvim.text, "");
  await nvim.input("new prompt");
  assert.equal((await nvim.snapshot()).lines.join("\n"), "new prompt");
});

test("entering insert mode clears the visible error, but keeps diagnostic history", async (t) => {
  const nvim = await engine(t, false);
  const grid = new GridModel();
  grid.apply([
    ["grid_resize", [1, 60, 6]],
    ["flush", []],
  ]);
  nvim.onRedraw = (events) => {
    grid.apply(events);
  };
  const display = () =>
    grid.frame.rows
      .map((row) => row.map((cell) => cell.text).join(""))
      .join("\n");
  async function until(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() > deadline)
        assert.fail(`Timed out waiting for grid update: ${display()}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  await nvim.input(":echoerr 'PI_NVIM_ERROR_TEST'<CR>");
  await until(() => display().includes("PI_NVIM_ERROR_TEST"));
  await nvim.input("i");
  await until(
    () =>
      grid.frame.mode === "insert" && !display().includes("PI_NVIM_ERROR_TEST"),
  );
  const history = await nvim.rpc.request<{ output: string }>("nvim_exec2", [
    "messages",
    { output: true },
  ]);
  assert.ok(history.output.includes("PI_NVIM_ERROR_TEST"));
  assert.equal((await nvim.snapshot()).mode, "i");
});

test("real Neovim: multiline, motions, text objects, undo and exact submission ordering", async (t) => {
  const nvim = await engine(t);
  await nvim.input("hello world<CR>second line<Esc>gg0dw");
  assert.equal((await nvim.snapshot()).lines.join("\n"), "world\nsecond line");
  await nvim.input("u");
  assert.equal(
    (await nvim.snapshot()).lines.join("\n"),
    "hello world\nsecond line",
  );
  await nvim.input("ciwgoodbye<Esc>");
  assert.equal(
    (await nvim.snapshot()).lines.join("\n"),
    "goodbye world\nsecond line",
  );
  const sent: string[] = [];
  nvim.onSubmit = (text) => sent.push(text);
  // Deliberately do not await input before submitting.
  const typing = nvim.input("Goimmediate final edit");
  const submission = nvim.submit();
  await Promise.all([typing, submission]);
  assert.deepEqual(sent, ["goodbye world\nsecond line\nimmediate final edit"]);
  assert.equal(nvim.text, "");
});

test("a split operator is not interrupted by ordinary input RPCs", async (t) => {
  const nvim = await engine(t);
  await nvim.input("one two<Esc>0");
  await nvim.input("d");
  await nvim.input("w");
  assert.equal((await nvim.snapshot()).lines.join("\n"), "two");
});

test("replacement generations, Unicode, literal paste and trailing newlines", async (t) => {
  const nvim = await engine(t);
  const one = nvim.replace("stale");
  const two = nvim.replace("你好 👋\nlast\n");
  assert.equal(nvim.text, "你好 👋\nlast\n");
  await Promise.all([one, two]);
  assert.equal(nvim.text, "你好 👋\nlast\n");
  await nvim.paste("<Esc>\u001b[31m pasted\n");
  assert.equal(
    (await nvim.snapshot()).lines.join("\n"),
    "你好 👋\nlast\n<Esc>\u001b[31m pasted\n",
  );
});

test("isolation: no user init, shada, plugin manager or normal XDG paths", async (t) => {
  const nvim = await engine(t);
  const state = await nvim.rpc.request<Record<string, unknown>>(
    "nvim_exec_lua",
    [
      "return {init=vim.env.MYVIMRC or '', config=vim.fn.stdpath('config'), data=vim.fn.stdpath('data'), shada=vim.o.shadafile, swap=vim.o.swapfile, plugins=vim.o.loadplugins}",
      [],
    ],
  );
  assert.equal(state.init, "");
  assert.match(String(state.config), /pi-nvim-input-/);
  assert.match(String(state.data), /pi-nvim-input-/);
  assert.equal(state.shada, "NONE");
  assert.equal(state.swap, false);
  assert.equal(state.plugins, false);
});

test("resize, follow-up, direct commands, and clean process exit", async (t) => {
  const nvim = await engine(t);
  await nvim.resize(15, 3);
  let sent: [string, boolean] | undefined;
  nvim.onSubmit = (text, followUp) => {
    sent = [text, followUp];
  };
  await nvim.replace("follow me");
  await nvim.submit(true);
  assert.deepEqual(sent, ["follow me", true]);
  await nvim.input("direct<Esc>:PiSend<CR>");
  await nvim.snapshot();
  assert.deepEqual(sent, ["direct", false]);
  const pid = nvim.rpc.pid!;
  await nvim.close();
  assert.throws(() => process.kill(pid, 0));
});

test(":w sends once, resets to insert, and leaves native search/other commands alone", async (t) => {
  const nvim = await engine(t);
  const sent: string[] = [];
  nvim.onSubmit = (text) => {
    sent.push(text);
  };
  await nvim.input("hello<CR>world<Esc>:w<CR>");
  assert.equal((await nvim.snapshot()).mode, "i");
  assert.equal(nvim.text, "");
  assert.deepEqual(sent, ["hello\nworld"]);
  await nvim.input("<Esc>:w<CR>");
  await nvim.snapshot();
  assert.equal(sent.length, 1); // Empty writes do not submit.
  await nvim.input("iworld<Esc>/w<CR>:let g:pi_test_word = 'w'<CR>");
  assert.equal((await nvim.snapshot()).lines.join("\n"), "world");
  assert.equal(sent.length, 1);
  const state = await nvim.rpc.request<{ kind: string; word: string }>(
    "nvim_exec_lua",
    ["return {kind=vim.bo.buftype, word=vim.g.pi_test_word}", []],
  );
  assert.equal(state.kind, "nofile");
  assert.equal(state.word, "w");
});

test("missing executable fails without hanging", async () => {
  const nvim = new NvimEngine(process.cwd(), "/nonexistent/pi-nvim", 500);
  await assert.rejects(nvim.start(), /ENOENT/);
  await nvim.close();
});

test("large multiline paste does not hit JavaScript argument limits", async (t) => {
  const nvim = await engine(t);
  const text = "x\n".repeat(150000);
  const state = await nvim.paste(text);
  assert.equal(state.lines.length, 150001);
  assert.equal(nvim.text, text);
  assert.equal(nvim.text, text); // Cached getter.
  await nvim.input("done");
  assert.equal((await nvim.snapshot()).lines.at(-1), "done");
});

test("large printable bursts arrive intact through bounded input RPCs", async (t) => {
  const nvim = await engine(t);
  const original = nvim.rpc.request.bind(nvim.rpc);
  let submitted = 0,
    calls = 0,
    largest = 0;
  nvim.rpc.request = async <T = unknown>(
    method: string,
    args: unknown[] = [],
  ): Promise<T> => {
    if (method === "nvim_input") {
      const bytes = (args[0] as Uint8Array).byteLength;
      submitted += bytes;
      calls++;
      largest = Math.max(largest, bytes);
    }
    return original<T>(method, args);
  };
  const text = "x".repeat(8000) + "你好👋".repeat(200);
  await nvim.input(text);
  assert.equal((await nvim.snapshot()).lines.join("\n"), text);
  assert.ok(calls > 1);
  assert.ok(largest <= 1024);
  assert.ok(
    submitted < Buffer.byteLength(text) * 2,
    "Avoid retransmitting the entire unsent suffix",
  );
});

test("100,000-byte input retries bounded suffixes without quadratic encoding", async (t) => {
  const nvim = await engine(t);
  const original = nvim.rpc.request.bind(nvim.rpc);
  const received: Uint8Array[] = [];
  let submitted = 0,
    calls = 0;
  nvim.rpc.request = async <T = unknown>(
    method: string,
    args: unknown[] = [],
  ): Promise<T> => {
    if (method !== "nvim_input") return original<T>(method, args);
    const keys = args[0] as Uint8Array;
    submitted += keys.byteLength;
    calls++;
    if (calls % 3 === 1) return 0 as T;
    const accepted = Math.min(256, keys.length);
    received.push(keys.slice(0, accepted));
    return accepted as T;
  };
  const text = "x".repeat(100000);
  await nvim.input(text);
  assert.equal(Buffer.concat(received).toString("utf8"), text);
  assert.ok(
    submitted < text.length * 5,
    "Retries are bounded by chunk size, not the entire burst",
  );
});

test("input retries zero/partial acceptance while preserving Unicode and notation", async (t) => {
  const nvim = await engine(t);
  const original = nvim.rpc.request.bind(nvim.rpc);
  let attempts = 0;
  nvim.rpc.request = async <T = unknown>(
    method: string,
    args: unknown[] = [],
  ): Promise<T> => {
    if (method === "nvim_input") {
      attempts++;
      if (attempts <= 2) return 0 as T;
      if (attempts === 3)
        return original<T>(method, [(args[0] as Uint8Array).subarray(0, 1)]);
    }
    return original<T>(method, args);
  };
  await nvim.input("你好<lt>👋");
  assert.equal((await nvim.snapshot()).lines.join("\n"), "你好<👋");
  assert.ok(attempts >= 4);
});

test("permanent input saturation times out once rather than dropping a suffix silently", async (t) => {
  const nvim = new NvimEngine(process.cwd(), "nvim", 250);
  t.after(() => nvim.close());
  const failures: Error[] = [];
  nvim.onFailure = (error) => failures.push(error);
  await nvim.start();
  const original = nvim.rpc.request.bind(nvim.rpc);
  nvim.rpc.request = async <T = unknown>(
    method: string,
    args: unknown[] = [],
  ): Promise<T> =>
    method === "nvim_input" ? (0 as T) : original<T>(method, args);
  await assert.rejects(nvim.input("ihello"), /backpressure timed out/);
  assert.equal(failures.length, 1);
});

test("all text operations enforce payload admission before changing the synchronous mirror", async (t) => {
  const nvim = await engine(t);
  await nvim.replace("keep");
  const generation = nvim.generation;
  const large = "x".repeat(MAX_INPUT_BYTES + 1);
  await assert.rejects(nvim.input(large), /queue limit/);
  await assert.rejects(nvim.paste(large), /queue limit/);
  await assert.rejects(nvim.replace(large), /queue limit/);
  await assert.rejects(nvim.apply([large], [1, 0]), /queue limit/);
  assert.equal(nvim.text, "keep");
  assert.equal(nvim.generation, generation);
  await nvim.input("!");
  assert.equal((await nvim.snapshot()).lines.join("\n"), "keep!");
});

test("pending resizes coalesce to the latest dimensions", async (t) => {
  const nvim = await engine(t);
  const original = nvim.rpc.request.bind(nvim.rpc);
  const sizes: unknown[][] = [];
  nvim.rpc.request = async <T = unknown>(
    method: string,
    args: unknown[] = [],
  ): Promise<T> => {
    if (method === "nvim_ui_try_resize") sizes.push(args);
    return original<T>(method, args);
  };
  await Promise.all([
    nvim.resize(10, 3),
    nvim.resize(20, 4),
    nvim.resize(30, 5),
  ]);
  assert.deepEqual(sizes, [[30, 5]]);
});

test("Lua rejects unknown actions without poisoning the next barrier", async (t) => {
  const nvim = await engine(t);
  await assert.rejects(
    nvim.rpc.request("nvim_exec_lua", [
      "return _G.pi_input.prepare(...)",
      [{ kind: "typo", id: 1 }],
    ]),
    /Unknown Pi editor action/,
  );
  assert.equal((await nvim.snapshot()).mode, "i");
});

test("coalesced line updates match snapshots across overlapping edits and generations", async (t) => {
  const nvim = await engine(t);
  const original = nvim.rpc.onNotification;
  const mismatches: unknown[] = [];
  let lineUpdates = 0;
  nvim.rpc.onNotification = (method, args) => {
    if (method === "pi_input_lines") lineUpdates++;
    if (method === "pi_input_result" && args[1] === true) {
      const state = args[2] as { generation: number; lines: string[] };
      if (
        state.generation === nvim.generation &&
        nvim.text !== state.lines.join("\n")
      )
        mismatches.push({ mirror: nvim.text, snapshot: state.lines });
    }
    original(method, args);
  };
  await nvim.input("x".repeat(3000));
  await nvim.snapshot();
  assert.ok(
    lineUpdates < 100,
    "Bulk typing must not send a full line per character",
  );
  for (const keys of [
    "<Esc>gg0d$ione<CR>two<CR>three<Esc>gg0dwGoend<Esc>",
    "ggOstart<Esc>2jddGopost<Esc>gg2dd",
    "G$a!<Esc>ggOzero<CR>one<Esc>Gddggdd",
  ]) {
    await nvim.input(keys);
    await nvim.snapshot();
  }
  await nvim.rpc.request("nvim_exec_lua", [
    `
    local b = vim.api.nvim_get_current_buf()
    for i = 1, 100 do
      local count = vim.api.nvim_buf_line_count(b)
      local first = (i * 17) % (count + 1)
      local last = math.min(count, first + (i % 3))
      local lines = i % 4 == 0 and {} or { 'item' .. i, 'second' }
      vim.api.nvim_buf_set_lines(b, first, last, false, lines)
    end
  `,
    [],
  ]);
  await nvim.snapshot();
  await nvim.replace("new generation\nlast");
  await nvim.input("G$a!<Esc>ggdd");
  await nvim.snapshot();
  assert.deepEqual(mismatches, []);
});

test("start and close are idempotent and a closed engine cannot restart", async () => {
  const nvim = new NvimEngine(process.cwd());
  const first = nvim.start();
  assert.equal(nvim.start(), first);
  await first;
  const closed = nvim.close();
  assert.equal(nvim.close(), closed);
  await closed;
  await assert.rejects(nvim.start(), /closed/);
});

test("invalid input acknowledgements trigger a single safe failure", async (t) => {
  const nvim = await engine(t);
  const failures: Error[] = [];
  nvim.onFailure = (error) => failures.push(error);
  const original = nvim.rpc.request.bind(nvim.rpc);
  nvim.rpc.request = async <T = unknown>(
    method: string,
    args: unknown[] = [],
  ): Promise<T> =>
    method === "nvim_input" ? (10000 as T) : original<T>(method, args);
  await assert.rejects(
    nvim.input("hello"),
    /Invalid Neovim input acknowledgement/,
  );
  assert.equal(failures.length, 1);
  await assert.rejects(nvim.input("next"), /closed/);
});
