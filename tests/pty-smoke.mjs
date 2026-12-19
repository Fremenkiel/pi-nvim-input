#!/usr/bin/env node
/** Real PTY coverage using the OS script/stty utilities. No native npm modules. */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const ansi = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\x07|\x1b\\))/g;
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

async function run(mode) {
  if (!["darwin", "linux"].includes(process.platform))
    throw new Error(
      "PTY smoke tests require macOS or Linux with script and stty",
    );
  const directory = await mkdtemp(join(tmpdir(), "pi-nvim-pty-"));
  const record = join(directory, "prompts.jsonl");
  const env = {
    ...process.env,
    TERM: "xterm-256color",
    PI_OFFLINE: "1",
    PI_NVIM_TEST_RECORD: record,
  };
  delete env.PI_NVIM_INPUT_DISABLE;
  const command = [
    process.env.PI_NVIM_TEST_CLI ?? "pi",
    "--offline",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-mcp",
    "--no-approve",
    "--tui-mode",
    mode,
    "-e",
    process.env.PI_NVIM_TEST_EXTENSION ?? join(root, "src/index.ts"),
    "-e",
    join(root, "tests/fixture.ts"),
  ];
  const shell = `stty rows 36 cols 100; printf 'PI_NVIM_PTY %s %s\\n' "$$" "$(tty)"; exec ${command.map(quote).join(" ")}`;
  const args =
    process.platform === "darwin"
      ? ["-q", "/dev/null", "sh", "-c", shell]
      : ["-q", "-e", "-c", shell, "/dev/null"];
  // Node's "pipe" stdin is a socket on macOS, which BSD script rejects.
  // cat supplies a real OS pipe without a native PTY dependency.
  const child = spawn(
    "sh",
    ["-c", 'cat | exec "$@"', "pi-pty", "script", ...args],
    {
      cwd: directory,
      env,
      stdio: "pipe",
      detached: true,
    },
  );
  let output = "",
    queryTail = "",
    spawnError,
    exited = false,
    pid,
    tty;
  const exit = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    }),
  );
  child.on("error", (error) => {
    spawnError = error;
  });
  child.stdin.on("error", () => {}); // Failure is reported with the captured terminal output.
  child.stderr.setEncoding("utf8").on("data", (text) => {
    output = (output + text).slice(-2 * 1024 * 1024);
  });
  child.stdout.setEncoding("utf8").on("data", (text) => {
    output = (output + text).slice(-2 * 1024 * 1024);
    const startup = /PI_NVIM_PTY (\d+) (\/dev\/\S+)/.exec(output);
    if (startup) {
      pid = Number(startup[1]);
      tty = startup[2];
    }
    const queries = queryTail + text;
    for (const _ of queries.matchAll(/\x1b\[6n/g))
      child.stdin.write("\x1b[1;1R");
    queryTail = queries.slice(-3);
  });
  const plain = () => output.replace(ansi, "");
  async function wait(predicate, label, timeout = 15000) {
    const end = Date.now() + timeout;
    while (!(await predicate())) {
      if (spawnError) throw spawnError;
      if (exited)
        throw new Error(
          `Pi exited during ${label}: ${JSON.stringify(await exit)}\n${plain().slice(-6000)}`,
        );
      if (Date.now() >= end)
        throw new Error(`Timeout: ${label}\n${plain().slice(-6000)}`);
      await delay(20);
    }
  }
  async function send(text) {
    child.stdin.write(text);
    await delay(100);
  }
  async function records() {
    try {
      return (await readFile(record, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  try {
    await wait(
      () => tty && plain().includes("NORMAL"),
      "normal-mode inline editor startup",
    );
    await send("iPI_NVIM_TEST one\rsecond");
    await send("\x1b");
    await send("G0cwchanged\x1b");
    await send(":w\r");
    await wait(async () => (await records()).length === 1, "multiline submit");
    assert.deepEqual(await records(), ["PI_NVIM_TEST one\nchanged"]);
    await send("iPI_NVIM_TEST next draft\x13");
    await wait(
      async () => (await records()).length === 2,
      "editing after transcript updates",
    );
    assert.equal((await records())[1], "PI_NVIM_TEST next draft");
    execFileSync("stty", [
      process.platform === "darwin" ? "-f" : "-F",
      tty,
      "rows",
      "24",
      "cols",
      "55",
    ]);
    process.kill(pid, "SIGWINCH");
    await send("i/nvim-input disable\x13");
    await delay(500);
    await send("/nvim-input enable\r");
    await delay(700);
    await send("iPI_NVIM_TEST reenabled\x13");
    await wait(
      async () => (await records()).length === 3,
      "re-enabled inline editor",
    );
    assert.equal((await records())[2], "PI_NVIM_TEST reenabled");
    await send("i/reload\x13");
    await delay(1000);
    await send("iPI_NVIM_TEST reloaded\x13");
    await wait(async () => (await records()).length === 4, "reload lifecycle");
    assert.equal((await records())[3], "PI_NVIM_TEST reloaded");
    await send("i/quit\x13");
    child.stdin.end();
    await wait(() => exited, "clean exit");
    assert.equal((await exit).code, 0);
    console.log(
      `PASS: ${mode}: startup, Vim edit, multiline submit, transcript updates, resize, disable/enable, reload, exit`,
    );
  } finally {
    if (!exited) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      if (pid) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      await Promise.race([exit, delay(2000)]);
      if (!exited) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await exit;
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
}

for (const mode of process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["regular", "fullscreen"])
  await run(mode);
