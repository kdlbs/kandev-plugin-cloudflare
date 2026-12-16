// Opt-in cloud transport check. The installed browser test covers the plugin UI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const { values } = parseArgs({ options: { package: { type: "string" } } });
const {
  KANDEV_CLOUDFLARE_LIVE: enabled,
  WORKER_URL: origin,
  WORKER_TOKEN: secret,
  KANDEV_API_URL: api,
} = process.env;
if (enabled !== "1" || !origin || !secret || !api)
  throw Error(
    "Live checks require explicit opt-in, a dedicated Worker, a secret and a reachable Kandev API.",
  );
assert.ok(origin === new URL(origin).origin && origin.startsWith("https://"));
const endpoint = new URL(api);
assert.ok(
  secret.length >= 32 &&
    endpoint.protocol === "https:" &&
    !endpoint.username &&
    !endpoint.password &&
    !endpoint.search &&
    !endpoint.hash,
);
const manifest = execFileSync(
  "tar",
  ["-xOzf", values.package, "manifest.yaml"],
  { encoding: "utf8" },
);
assert.ok(/^id: "?kandev-plugin-cloudflare"?$/m.test(manifest));
const runtime = readFileSync(".build/host/kandev/bin/agentctl");
const hash = (data) => createHash("sha256").update(data).digest("hex");
async function call(op, body = {}) {
  const response = await fetch(origin + "/__kandev/v1/" + op, {
    method: "POST",
    headers: {
      authorization: "Bearer " + secret,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw Error(op + " failed with HTTP " + response.status);
  return response.json();
}
const { version, deployment } = await call("check");
assert.equal(version, 1);
assert.ok(deployment);
async function run(minutes, exercise) {
  const request = {
    key: hash(randomUUID()),
    deployment,
    digest: hash("smoke"),
    runtime: randomUUID(),
    generation: "1",
    minutes,
  };
  console.log("Test operation", request.key);
  try {
    const first = await call("admit", request);
    const retry = await call("admit", request);
    assert.equal(first.handle, retry.handle);
    assert.equal(first.expires, retry.expires);
    await exercise({ ...request, handle: first.handle }, first.expires);
  } finally {
    const found = await call("recover", request);
    if (!["absent", "expired"].includes(found.phase)) {
      const owned = { ...request, handle: found.handle };
      await call("destroy", owned);
      const result = await call("inspect", owned);
      assert.ok(
        ["absent", "expired"].includes(result.phase),
        "Check the printed operation for an unresolved sandbox",
      );
    }
  }
}
async function runtimeRequest(input, port, path, authorization, body) {
  const { token } = await call("lease", { ...input, port });
  assert.ok(token);
  const headers = {
    "X-Kandev-Sandbox-Lease": token,
    "Content-Type": "application/json",
  };
  if (authorization) headers.Authorization = "Bearer " + authorization;
  const response = await fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers,
    redirect: "error",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  assert.ok(response.ok, path + " returned " + response.status);
  return response.json();
}
await run(5, async (input, expires) => {
  const batch = 4 << 20;
  for (let offset = 0; offset < runtime.length; offset += batch) {
    const data = runtime.subarray(offset, offset + batch);
    const result = await call("chunk", {
      ...input,
      offset,
      data: data.toString("base64"),
    });
    assert.equal(result.size, offset + data.length);
  }
  const nonce = randomBytes(32).toString("hex");
  const ready = await call("start", {
    ...input,
    nonce,
    api,
    size: runtime.length,
    sha256: hash(runtime),
    port: 8765,
  });
  assert.equal(ready.phase, "ready");
  const { token } = await runtimeRequest(input, 8765, "/auth/handshake", null, {
    nonce,
  });
  assert.ok(token);
  const { port } = await runtimeRequest(
    input,
    8765,
    "/api/v1/instances",
    token,
    {
      id: input.runtime,
      workspace_path: "/workspace",
      agent_command: "node",
      protocol: "acp",
      auto_start: false,
    },
  );
  assert.ok(port >= 41001 && port <= 41100);
  await runtimeRequest(input, port, "/health", token);
  const attached = await call("attach", input);
  assert.equal(attached.expires, expires);
  assert.equal(attached.handle, input.handle);
  await runtimeRequest(input, port, "/health", token);
});
await run(1, async (input, expires) => {
  await delay(Math.max(0, expires - Date.now() + 2000));
  const result = await call("inspect", input);
  assert.equal(result.phase, "expired");
  const lease = await call("lease", { ...input, port: 8765 });
  assert.ok(!lease.token);
});
console.log(
  "Worker admission, runtime handshake, instance routing, attach, cleanup and expiry passed.",
);
