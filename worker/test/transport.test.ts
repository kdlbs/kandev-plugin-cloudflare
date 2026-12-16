import { test } from "node:test";
import assert from "node:assert/strict";
import { sign, verify, forward } from "../src/transport.ts";
test("bind a lease to the exact port, generation and handle", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const key = "x".repeat(64);
  const state = {
    key: "a".repeat(64),
    generation: "2",
    handle: "h",
    phase: "ready",
    expires: 200000,
  };
  for (const port of [8765, 41002]) {
    const token = await sign(key, { ...state, port });
    const lease = await verify(key, token);
    assert.equal(lease.port, port);
    assert.equal(await verify(key, token + "x"), null);
    const req = new Request("https://test/agent?x=y", {
      headers: {
        Authorization: "Bearer host",
        "X-Kandev-Sandbox-Lease": token,
        ...(port === 8765 ? {} : { Upgrade: "websocket" }),
      },
    });
    const container = {
      running: true,
      getTcpPort(n) {
        assert.equal(n, port);
        return { fetch: (r) => r };
      },
    };
    const out = await forward(container, state, lease, req);
    assert.equal(out.url, req.url);
    assert.equal(out.headers.get("authorization"), "Bearer host");
    assert.equal(out.headers.get("upgrade"), req.headers.get("upgrade"));
    assert.equal(out.headers.has("x-kandev-sandbox-lease"), false);
    for (const delta of [
      { handle: "later" },
      { generation: "3" },
      { phase: "expired" },
      { expires: Date.now() },
    ]) {
      assert.equal(
        (await forward(container, { ...state, ...delta }, lease, req)).status,
        403,
      );
    }
    t.mock.timers.tick(100001);
    assert.equal(await verify(key, token), null);
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  }
});
