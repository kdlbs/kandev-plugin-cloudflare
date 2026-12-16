import { DurableObject } from "cloudflare:workers";
import { Machine, type Input, type RecordState } from "./sandbox.ts";
import { authorize, forward, leaseHeader, sign, verify } from "./transport.ts";

interface Env {
  WORKER_TOKEN: string;
  SANDBOX: DurableObjectNamespace<Sandbox>;
}
const prefix = "/__kandev/v1/";
const maxBody = 6 << 20;
function reject(status = 403) {
  return new Response(null, { status });
}

export class Sandbox extends DurableObject<Env> {
  private readonly machine: Machine;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container!;
    this.machine = new Machine(ctx.storage, container);
    if (container.running)
      ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(180000));
  }
  async alarm() {
    await this.machine.alarm();
  }
  async fetch(req: Request) {
    const lease = await verify(
      this.env.WORKER_TOKEN,
      req.headers.get(leaseHeader),
    );
    if (req.headers.has(leaseHeader) && !lease) return reject();
    if (lease) {
      const state = await this.ctx.storage.get<RecordState>("record");
      return forward(this.ctx.container!, state, lease, req);
    }
    const op = new URL(req.url).pathname.slice(prefix.length);
    const input = await req.json<Input>();
    const s = await this.machine.command(op, input);
    // Kandev requires more than 30 seconds to refresh a lease. The container
    // deadline is enforced independently on every request and by its alarm.
    const expires = Date.now() + 60000;
    if (op === "lease" && s.phase === "ready") {
      const token = await sign(this.env.WORKER_TOKEN, {
        ...s,
        port: input.port,
        expires,
      });
      return Response.json({ token, expires });
    }
    return Response.json({
      phase: s.phase,
      handle: s.handle,
      expires: s.expires,
      runtime: s.runtime,
      size: s.size,
    });
  }
}

export default {
  async fetch(req, env) {
    try {
      const path = new URL(req.url).pathname;
      if (req.headers.has(leaseHeader)) {
        const lease = await verify(
          env.WORKER_TOKEN,
          req.headers.get(leaseHeader),
        );
        if (!lease || path.startsWith(prefix)) return reject();
        return await env.SANDBOX.getByName(lease.key).fetch(req);
      }
      if (
        req.method !== "POST" ||
        !path.startsWith(prefix) ||
        !(await authorize(req.headers.get("authorization"), env.WORKER_TOKEN))
      )
        return reject();
      const deployment = env.SANDBOX.idFromName("deployment").toString();
      if (path === prefix + "check")
        return Response.json({ version: 1, deployment });
      const length = Number(req.headers.get("content-length"));
      if (!length || length > maxBody) return reject(413);
      const body = await req.text();
      const input = JSON.parse(body);
      if (input.deployment !== deployment || !/^[a-f0-9]{64}$/.test(input.key))
        return reject();
      return await env.SANDBOX.getByName(input.key).fetch(req.url, {
        method: "POST",
        body,
      });
    } catch {
      return reject(503);
    }
  },
} satisfies ExportedHandler<Env>;
