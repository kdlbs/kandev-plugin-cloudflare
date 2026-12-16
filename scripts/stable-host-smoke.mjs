// Run the released host and a non-allocating TLS Worker in a private Linux network.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, devices } from "playwright";

const { values } = parseArgs({
  options: {
    version: { type: "string" },
    package: { type: "string" },
    isolated: { type: "boolean" },
  },
});
assert.equal(values.version, "0.109.0");
const archive = resolve(values.package);
const cache = resolve(".build/host");
const hostFile = "kandev-linux-x64.tar.gz";
const shell = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
if (!values.isolated) {
  mkdirSync(cache, { recursive: true });
  if (!existsSync(resolve(cache, hostFile)))
    shell("gh", [
      "release",
      "download",
      "v" + values.version,
      "-R",
      "kdlbs/kandev",
      "-p",
      hostFile,
      "-p",
      hostFile + ".sha256",
      "--dir",
      cache,
      "--clobber",
    ]);
  shell("sha256sum", ["-c", hostFile + ".sha256"], { cwd: cache });
  shell("tar", [
    "--no-same-owner",
    "-xzf",
    resolve(cache, hostFile),
    "-C",
    cache,
    "kandev/bin/agentctl",
  ]);
  if (!existsSync(chromium.executablePath()))
    shell("npx", ["--no-install", "playwright", "install", "chromium"]);
  shell("unshare", [
    "-Urn",
    process.execPath,
    ...process.argv.slice(1),
    "--isolated",
  ]);
  process.exit(0);
}

const root = mkdtempSync("/tmp/cf-smoke-");
const base = "http://127.0.0.1:28843";
const id = "kandev-plugin-cloudflare";
const plugin = "/api/plugins/" + id;
const address = "192.0.2.1";
const origin = "https://" + address + ":8443";
const token = randomBytes(32).toString("hex");
let validChecks = 0,
  invalidChecks = 0,
  allocations = 0;
let host, browser, worker;
async function request(path, method = "GET", input) {
  const form = input instanceof FormData;
  const r = await fetch(base + path, {
    method,
    headers: form ? {} : { "Content-Type": "application/json" },
    body: form ? input : JSON.stringify(input),
  });
  assert.ok(r.ok, method + " " + path + " " + r.status);
  const text = await r.text();
  assert.ok(!text.includes(token), "credential leaked into readback");
  return text ? JSON.parse(text) : {};
}
async function start() {
  shell("ip", ["link", "set", "lo", "up"]);
  shell("ip", ["address", "add", address + "/32", "dev", "lo"]);
  shell("tar", [
    "--no-same-owner",
    "-xzf",
    resolve(cache, hostFile),
    "-C",
    root,
  ]);
  const cert = root + "/tls.crt",
    key = root + "/tls.key";
  shell(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + address,
      "-addext",
      "subjectAltName=IP:" + address,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "pipe" },
  );
  worker = createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      req.resume();
      if (req.url !== "/__kandev/v1/check" || req.method !== "POST") {
        allocations++;
        res.writeHead(403).end();
        return;
      }
      if (req.headers.authorization !== "Bearer " + token) {
        invalidChecks++;
        res.writeHead(403).end();
        return;
      }
      validChecks++;
      res.end(JSON.stringify({ version: 1, deployment: "isolated" }));
    },
  );
  worker.listen(8443, address);
  await once(worker, "listening");
  host = spawn(
    root + "/kandev/bin/kandev",
    ["run", "--headless", "--port", "28843"],
    {
      cwd: root,
      stdio: "ignore",
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        XDG_CONFIG_HOME: root + "/config",
        XDG_DATA_HOME: root + "/data",
        XDG_CACHE_HOME: root + "/cache",
        XDG_STATE_HOME: root + "/state",
        LANG: "C.UTF-8",
        SSL_CERT_FILE: cert,
        KANDEV_SERVER_HOST: "127.0.0.1",
        KANDEV_FEATURES_OFFICE: "false",
      },
    },
  );
  for (let i = 0; i < 180; i++) {
    assert.equal(host.exitCode, null, "Kandev exited");
    if (
      await fetch(base + "/ready")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await delay(500);
  }
  assert.equal((await request("/health")).version, "v" + values.version);
  const body = new FormData();
  body.append(
    "package",
    new Blob([readFileSync(archive)], { type: "application/gzip" }),
    "plugin.tar.gz",
  );
  await request("/api/plugins/install", "POST", body);
}

async function provider() {
  const all = await request("/api/v1/executors");
  const items = all.executors.filter((e) => e.provider?.plugin_id === id);
  assert.equal(items.length, 1);
  assert.equal(items[0].provider.key, "sandbox");
  return items[0];
}
async function configure(secret) {
  await request(plugin, "PATCH", {
    config: { worker_url: origin, worker_token: origin + "#" + secret },
  });
  const read = await request(plugin + "/config");
  assert.ok(JSON.stringify(read).includes(origin));
  assert.ok(!JSON.stringify(read).includes(secret));
}
async function profiles(page, phone, executor) {
  const name = phone ? "Phone sandbox" : "Desktop sandbox";
  const click = (locator) => (phone ? locator.tap() : locator.click());
  const byID = (id) => page.getByTestId(id);
  await page.goto(base + "/settings/executors");
  await click(
    byID("executor-profiles-card-" + executor.id).getByRole("button", {
      name: "Add",
      exact: true,
    }),
  );
  await page.locator("#plugin-executor-profile-name").fill(name);
  const lifetime = page.locator("#executor-profile-lifetime_minutes");
  await lifetime.fill("361");
  const create = page.getByRole("button", {
    name: "Create Profile",
    exact: true,
  });
  await click(create);
  await byID("plugin-executor-profile-create-form")
    .getByRole("alert")
    .first()
    .waitFor();
  await lifetime.fill("60");
  const created = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/profiles"),
  );
  await click(create);
  const r = await created;
  assert.ok(r.ok(), "profile creation returned " + r.status());
  const profile = await r.json();
  const editor = byID("plugin-executor-profile-page");
  await editor.waitFor();
  assert.match(await editor.innerText(), /6 hours/i);
  assert.ok((await lifetime.boundingBox()).height >= (phone ? 44 : 28));
  if (phone) {
    for (const width of [767, 768, 393]) {
      await page.setViewportSize({ width, height: 851 });
      const n = await page.locator("#executor-profile-name").boundingBox();
      const retention = await byID("executor-profile-retention").boundingBox();
      assert.ok(
        width < 768
          ? retention.y >= n.y + n.height - 1
          : retention.x > n.x + 100,
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
  }
  await lifetime.fill("45");
  const saved = page.waitForResponse(
    (r) =>
      r.request().method() === "PATCH" &&
      r.url().endsWith("/profiles/" + profile.id),
  );
  const save = byID("settings-floating-save").getByRole("button", {
    name: "Save changes",
  });
  if (phone) await save.tap();
  else await save.press("Enter");
  assert.ok((await saved).ok());
  await page.reload();
  await editor.waitFor();
  assert.equal(await lifetime.inputValue(), "45");
  await page.screenshot({
    path: resolve(".build", phone ? "phone.png" : "desktop.png"),
  });
  await page.goto(base + "/");
  await click(byID(phone ? "mobile-fab" : "create-task-button").first());
  const selector = byID("executor-profile-selector");
  await click(selector);
  await click(page.locator('[cmdk-item][data-value="' + profile.id + '"]'));
  assert.ok((await selector.innerText()).includes(name));
  console.log(name + " created, edited, reloaded and selected");
  return profile;
}
try {
  await start();
  assert.equal((await request(plugin)).status, "active");
  assert.equal(
    (await fetch(base + plugin + "/webhooks/ping", { method: "POST" })).status,
    404,
  );
  const executor = await provider();
  await configure("x".repeat(64));
  const rejected = await fetch(
    base + "/api/v1/executors/" + executor.id + "/profiles",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Denied",
        config: { lifetime_minutes: "60" },
      }),
    },
  );
  assert.ok(!rejected.ok);
  assert.ok(invalidChecks > 0, "invalid token never reached TLS fixture");
  await configure(token);
  browser = await chromium.launch();
  for (const phone of [false, true]) {
    const page = await browser.newPage(
      phone ? devices["Pixel 5"] : { viewport: { width: 1366, height: 900 } },
    );
    page.setDefaultTimeout(10000);
    await page.addInitScript(() =>
      localStorage.setItem("kandev.onboarding.completed", "true"),
    );
    try {
      const profile = await profiles(page, phone, executor);
      await request(plugin + "/disable", "POST");
      const unavailable = await provider();
      assert.equal(unavailable.provider.available, false);
      assert.ok(unavailable.profiles.some((p) => p.id === profile.id));
      await request(plugin + "/enable", "POST");
      assert.equal((await provider()).provider.available, true);
    } catch (error) {
      console.error(
        (await page.locator("body").innerText())
          .replaceAll(token, "[masked]")
          .slice(-800),
      );
      throw error;
    } finally {
      await page.close();
    }
  }
  assert.ok(validChecks > 0);
  assert.equal(allocations, 0);
  console.log(
    "Worker validation, redaction, lifecycle and browser checks passed",
  );
} finally {
  await browser?.close();
  worker?.close();
  if (host && host.exitCode === null) {
    host.kill();
    await Promise.race([
      once(host, "exit"),
      delay(8000, undefined, { ref: false }),
    ]);
    if (host.exitCode === null && host.signalCode === null)
      process.kill(-host.pid, "SIGKILL");
  }
  rmSync(root, { recursive: true, force: true });
}
