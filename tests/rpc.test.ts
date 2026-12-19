import test from "node:test";
import assert from "node:assert/strict";
import { RpcClient } from "../src/rpc.ts";

function client(t: test.TestContext, source: string): RpcClient {
  const rpc = new RpcClient(2000);
  t.after(() => rpc.close());
  rpc.start(
    process.execPath,
    ["--input-type=module", "-e", source],
    process.cwd(),
    process.env,
  );
  return rpc;
}

test("RPC decodes split packets and notifications while matching request IDs", async (t) => {
  const rpc = client(
    t,
    `
    import {encode, decodeMultiStream} from '@msgpack/msgpack';
    for await (const packet of decodeMultiStream(process.stdin)) {
      process.stdout.write(encode([2, 'notice', ['hello']]));
      const reply = encode([1, packet[1], null, packet[3]]);
      process.stdout.write(reply.subarray(0, 2));
      await new Promise(resolve => setTimeout(resolve, 5));
      process.stdout.write(reply.subarray(2));
    }
  `,
  );
  const notices: unknown[] = [];
  rpc.onNotification = (method, args) => notices.push([method, args]);
  assert.deepEqual(await rpc.request("echo", ["你好", 42]), ["你好", 42]);
  assert.deepEqual(notices, [["notice", ["hello"]]]);
});

test("RPC rejects malformed records and outstanding requests promptly", async (t) => {
  for (const packet of [[1, "bad-id", null, "value"], [2, "notice", 42], [9]]) {
    await t.test(JSON.stringify(packet), async (t) => {
      const rpc = client(
        t,
        `
        import {encode} from '@msgpack/msgpack';
        process.stdin.resume();
        process.stdout.write(encode(${JSON.stringify(packet)}));
      `,
      );
      const failures: Error[] = [];
      rpc.onFailure = (error) => failures.push(error);
      await assert.rejects(rpc.request("pending"), /Malformed/);
      assert.equal(failures.length, 1);
    });
  }
});

test("RPC detects stdout EOF even when the child stays alive", async (t) => {
  const rpc = client(
    t,
    `
    process.stdin.resume();
    process.stdout.end();
    setInterval(() => {}, 1000);
  `,
  );
  await assert.rejects(rpc.request("pending"), /stream ended/);
});
