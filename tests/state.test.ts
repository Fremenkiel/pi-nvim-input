import test from "node:test";
import assert from "node:assert/strict";
import { OperationQueue, linesBytes } from "../src/queue.ts";
import { PromptHistory } from "../src/history.ts";
import { Draft, byteToUtf16, utf16ToByte } from "../src/text.ts";
import { notification } from "../src/protocol.ts";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("queue accounts at admission, bounds bytes and operations, and recovers after rejection", async () => {
  const queue = new OperationQueue(10, 2);
  const held = gate();
  const first = queue.enqueue(() => held.promise, 6);
  const order: number[] = [];
  const second = queue.enqueue(async () => {
    order.push(2);
  }, 4);
  assert.deepEqual(queue.pending, { bytes: 10, operations: 2 });
  let admitted = false;
  await assert.rejects(
    queue.enqueue(
      async () => {},
      1,
      () => {
        admitted = true;
      },
    ),
    /limit/,
  );
  assert.equal(admitted, false);
  await assert.rejects(
    queue.enqueue(async () => {}, 0),
    /limit/,
  );
  held.release();
  await Promise.all([first, second]);
  assert.deepEqual(order, [2]);
  assert.deepEqual(queue.pending, { bytes: 0, operations: 0 });
  await assert.rejects(
    queue.enqueue(async () => {
      throw new Error("operation failed");
    }, 8),
    /failed/,
  );
  await queue.enqueue(async () => {});
  assert.deepEqual(queue.pending, { bytes: 0, operations: 0 });
});

test("queue close skips waiting work and releases its accounting", async () => {
  const queue = new OperationQueue();
  const held = gate();
  const first = queue.enqueue(() => held.promise, 5);
  await Promise.resolve();
  let ran = false;
  const second = queue.enqueue(async () => {
    ran = true;
  }, 5);
  const rejected = assert.rejects(second, /closed/);
  queue.close();
  await assert.rejects(
    queue.enqueue(async () => {}),
    /closed/,
  );
  held.release();
  await Promise.all([first, rejected]);
  assert.equal(ran, false);
  assert.deepEqual(queue.pending, { bytes: 0, operations: 0 });
});

test("history bounds UTF-8 bytes, deduplicates, and restores the unsent draft", () => {
  const history = new PromptHistory(3, 8);
  history.add("one");
  history.add("two");
  history.add("三");
  assert.equal(history.browse(true, "draft"), "三");
  assert.equal(history.browse(true, "三"), "two");
  assert.equal(history.browse(true, "two"), "two"); // Oldest entry was evicted by byte budget.
  assert.equal(history.browse(false, "two"), "三");
  assert.equal(history.browse(false, "三"), "draft");
  history.add("two");
  history.add("too large to retain");
  assert.equal(history.browse(true, "new draft"), "two");
  assert.equal(history.browse(true, "two"), "三");
});

test("draft caches metadata, returns caller-owned lines, and converts Unicode columns", () => {
  const draft = new Draft();
  assert.equal(draft.set("👋 你好\nlast\n"), true);
  assert.equal(draft.lineCount, 3);
  const lines = draft.lines();
  lines[0] = "mutated";
  assert.equal(draft.line(0), "👋 你好");
  assert.equal(draft.set(draft.text), false);
  for (const [utf16, bytes] of [
    [0, 0],
    [2, 4],
    [3, 5],
    [4, 8],
    [5, 11],
  ]) {
    assert.equal(byteToUtf16(draft.line(0), bytes!), utf16);
    assert.equal(utf16ToByte(draft.line(0), utf16!), bytes);
  }
  assert.equal(linesBytes(["👋", "你", ""]), 9);
});

test("protocol accepts supported payloads and rejects malformed notifications", () => {
  const state = { lines: ["hello"], cursor: [1, 0], mode: "i", generation: 1 };
  assert.deepEqual(notification("pi_input_result", [1, true, state]), [
    1,
    true,
    state,
  ]);
  assert.deepEqual(notification("pi_input_result", [1, false, "error"]), [
    1,
    false,
    "error",
  ]);
  assert.deepEqual(notification("pi_input_lines", [1, 0, 1, ["new"]]), [
    1,
    0,
    1,
    ["new"],
  ]);
  assert.throws(
    () =>
      notification("pi_input_result", [1, true, { ...state, cursor: [0, 0] }]),
    /Malformed/,
  );
  assert.throws(
    () => notification("pi_input_result", [1, "true", state]),
    /Malformed/,
  );
  assert.throws(
    () => notification("pi_input_lines", [1, 3, 2, []]),
    /Malformed/,
  );
  assert.throws(
    () => notification("pi_input_lines", [1, 0, 1, [12]]),
    /Malformed/,
  );
  assert.throws(
    () => notification("pi_input_submit", ["hello", 1]),
    /Malformed/,
  );
  assert.throws(() => notification("pi_input_abort", ["extra"]), /Malformed/);
});
