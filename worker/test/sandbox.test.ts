import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Machine } from "../src/sandbox.ts";
import { authorize } from "../src/transport.ts";
const input = JSON.parse(
  readFileSync(
    new URL("../../tests/fixtures/worker/admit.json", import.meta.url),
    "utf8",
  ),
);
function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const data = new Map();
  const storage = {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => data.set(k, structuredClone(v)),
    setAlarm: async (n) => data.set("alarm", n),
  };
  const container = {
    running: false,
    images: { runtime: "img" },
    starts: 0,
    start() {
      this.running = true;
      this.starts++;
    },
    async setInactivityTimeout(n) {
      this.timeout = n;
    },
    async destroy() {
      if (this.fail) throw Error();
      this.running = false;
    },
    async exec(args, opts) {
      this.calls.push([args, opts]);
      return { exitCode: Promise.resolve(0) };
    },
    calls: [],
  };
  const machine = () => new Machine(storage, container);
  return { data, container, machine };
}
test("authenticate before allocation and fence retries and late starts", async (t) => {
  const { container, machine, data } = fixture(t);
  assert.equal(await authorize("Bearer wrong", "s".repeat(64)), false);
  assert.equal(await authorize("Bearer undefined", undefined), false);
  const a = machine();
  const first = a.command("admit", input);
  const duplicate = a.command("admit", input);
  const { handle, expires } = await first;
  assert.equal((await duplicate).handle, handle);
  const b = machine();
  assert.equal((await b.command("recover", input)).handle, handle);
  assert.equal((await b.command("admit", input)).expires, expires);
  assert.equal(container.starts, 1);
  await assert.rejects(b.command("admit", { ...input, digest: "changed" }));
  await assert.rejects(b.command("destroy", { ...input, handle: "other" }));
  assert.equal(container.running, true);
  t.mock.timers.tick(3600000);
  container.fail = true;
  await assert.rejects(b.alarm());
  assert.ok(data.get("alarm") > Date.now());
  container.fail = false;
  await b.alarm();
  assert.equal(container.running, false);
  assert.equal(
    (await b.command("inspect", { ...input, handle })).phase,
    "expired",
  );
  await assert.rejects(b.command("admit", input));
  assert.equal(container.starts, 1);
});
test("absence is final even when the provision request arrives late", async (t) => {
  const { machine, container } = fixture(t);
  assert.equal((await machine().command("recover", input)).phase, "absent");
  await assert.rejects(machine().command("admit", input));
  assert.equal(container.starts, 0);
});
test("only complete verified artifacts can start once", async (t) => {
  const { machine, container, data } = fixture(t);
  const m = machine();
  const { handle } = await m.command("admit", input);
  const arg = {
    ...input,
    handle,
    offset: 0,
    data: btoa("abc"),
    size: 3,
    sha256: "a".repeat(64),
    port: 8765,
    nonce: "secret-marker",
    api: "https://k.example/api/v1",
  };
  await assert.rejects(m.command("start", arg));
  await assert.rejects(m.command("chunk", { ...arg, offset: 1 }));
  await m.command("chunk", arg);
  const exec = container.exec;
  container.exec = async (args) => ({
    exitCode: Promise.resolve(args[0] === "sha256sum" ? 1 : 0),
  });
  await assert.rejects(m.command("start", arg));
  container.exec = exec;
  await m.command("start", arg);
  await assert.rejects(m.command("start", arg));
  assert.ok(!JSON.stringify([...data]).includes("secret-marker"));
  const next = { ...arg, generation: "2" };
  await m.command("attach", next);
  await assert.rejects(m.command("lease", arg));
  await assert.rejects(m.command("destroy", arg));
  assert.equal((await m.command("lease", next)).phase, "ready");
  container.running = false;
  assert.equal((await m.command("inspect", next)).phase, "absent");
  assert.equal(container.starts, 1);
});

test("a canceled waiter cannot cancel an admitted operation", async (t) => {
  const { machine, container } = fixture(t);
  const m = machine();
  const controller = new AbortController();
  const canceled = new Promise((_, reject) =>
    controller.signal.addEventListener("abort", () =>
      reject(Error("canceled")),
    ),
  );
  const pending = Promise.race([m.command("admit", input), canceled]);
  const surviving = m.command("admit", input);
  controller.abort();
  await assert.rejects(pending, /canceled/);
  const { handle, expires } = await surviving;
  t.mock.timers.tick(60000);
  await m.alarm();
  assert.equal(
    (await m.command("inspect", { ...input, handle })).expires,
    expires,
  );
  assert.equal(container.starts, 1);
  assert.equal(container.timeout, 180000);
  await m.command("destroy", { ...input, handle });
  assert.equal(
    (await m.command("destroy", { ...input, handle })).phase,
    "absent",
  );
});

test("upload a full batch without building an array of characters", async (t) => {
  const { machine, container } = fixture(t);
  const m = machine();
  const { handle } = await m.command("admit", input);
  const bytes = Buffer.alloc(4 << 20, 217);
  const arg = { ...input, handle, offset: 0, data: bytes.toString("base64") };
  const recorded = await m.command("chunk", arg);
  assert.equal(recorded.size, bytes.length);
  const body = await new Response(container.calls[0][1].stdin).arrayBuffer();
  assert.ok(bytes.equals(new Uint8Array(body)));
  await assert.rejects(m.command("chunk", arg));
  await assert.rejects(
    m.command("chunk", {
      ...arg,
      offset: bytes.length,
      data: Buffer.alloc(bytes.length + 1).toString("base64"),
    }),
  );
});
