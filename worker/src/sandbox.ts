export interface RecordState {
  key: string;
  digest: string;
  runtime: string;
  handle: string;
  generation: string;
  expires: number;
  size: number;
  port?: number;
  phase:
    | "allocating"
    | "upload"
    | "starting"
    | "ready"
    | "deleting"
    | "absent"
    | "expired";
}
export type Input = Pick<
  RecordState,
  "key" | "generation" | "digest" | "runtime" | "handle" | "size"
> & {
  minutes: number;
  offset: number;
  data: string;
  sha256: string;
  nonce: string;
  port: number;
  api: string;
};
const heartbeat = 60_000;
const maxBytes = 128 << 20;
function check(value: unknown): asserts value {
  if (!value) throw new Error("invalid operation");
}
function terminal(s: RecordState) {
  return s.phase === "absent" || s.phase === "expired";
}

export class Machine {
  private db: DurableObjectStorage;
  private container: Container;
  private tail = Promise.resolve();
  constructor(db: DurableObjectStorage, container: Container) {
    this.db = db;
    this.container = container;
  }
  // Serialize mutations across awaits, including expiry during a transfer.
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  command(op: string, input: Input) {
    return this.run(() => this.apply(op, input));
  }
  alarm() {
    return this.run(async () => {
      const s = await this.db.get<RecordState>("record");
      if (!s || terminal(s)) return;
      if (s.phase === "deleting" || Date.now() >= s.expires)
        await this.remove(s);
      else await this.keep(s);
    });
  }
  private async keep(s: RecordState) {
    await this.db.setAlarm(Math.min(s.expires, Date.now() + heartbeat));
    if (this.container.running)
      await this.container.setInactivityTimeout(3 * heartbeat);
  }
  private async save(s: RecordState) {
    await this.db.put("record", s);
    return s;
  }
  private async remove(s: RecordState) {
    if (terminal(s)) return s;
    await this.save({ ...s, phase: "deleting" });
    await this.db.setAlarm(Date.now() + 15000);
    if (this.container.running) await this.container.destroy();
    check(!this.container.running);
    return this.save({
      ...s,
      phase: Date.now() >= s.expires ? "expired" : "absent",
    });
  }
  private async allocate(input: Input) {
    const { key, digest, runtime, generation, minutes } = input;
    check(
      digest &&
        runtime &&
        Number.isInteger(minutes) &&
        minutes >= 1 &&
        minutes <= 360,
    );
    const s: RecordState = {
      key,
      digest,
      runtime,
      generation,
      expires: Date.now() + minutes * 60000,
      phase: "allocating",
      size: 0,
      handle: crypto.randomUUID(),
    };
    await this.keep(s);
    await this.save(s);
    this.container.start({
      image: this.container.images.runtime,
      enableInternet: true,
      entrypoint: ["sleep", "infinity"],
    });
    await this.keep(s);
    return this.save({ ...s, phase: "upload" });
  }
  private async apply(op: string, i: Input): Promise<RecordState> {
    check(/^\d{1,20}$/.test(i.generation));
    const s = await this.db.get<RecordState>("record");
    if (!s) {
      if (op === "admit") return this.allocate(i);
      // A late admission must not allocate after recovery reports absence.
      check(op === "recover" && !this.container.running);
      return this.save({
        key: i.key,
        generation: i.generation,
        phase: "absent",
        runtime: "",
        digest: "",
        size: 0,
        expires: 0,
        handle: "",
      });
    }
    check(s.key === i.key);
    if (op === "recover") return s;
    if (op === "admit") {
      check(
        i.digest === s.digest &&
          i.runtime === s.runtime &&
          !terminal(s) &&
          s.expires > Date.now() &&
          s.generation === i.generation,
      );
      return s;
    }
    check(
      i.handle &&
        i.handle === s.handle &&
        BigInt(i.generation) >= BigInt(s.generation),
    );
    if (op === "destroy") return this.remove(s);
    if (terminal(s)) return s;
    check(s.phase !== "deleting");
    if (s.expires <= Date.now()) return this.remove(s);
    if (!this.container.running) return this.save({ ...s, phase: "absent" });
    if (op === "inspect") return s;
    if (op === "attach") {
      check(s.phase === "ready" && i.runtime === s.runtime);
      return this.save({ ...s, generation: i.generation });
    }
    check(s.generation === i.generation);
    if (op === "lease") {
      check(
        s.phase === "ready" &&
          Number.isInteger(i.port) &&
          (i.port === s.port || (i.port >= 41001 && i.port <= 41100)),
      );
      return s;
    }
    check(s.phase === "upload");
    if (op === "chunk") return this.upload(s, i);
    check(op === "start");
    return this.bootstrap(s, i);
  }
  private async exec(args: string[], options: ContainerExecOptions = {}) {
    const p = await this.container.exec(args, {
      ...options,
      stdout: "ignore",
      stderr: "ignore",
      signal: AbortSignal.timeout(20000),
    });
    check((await p.exitCode) === 0);
  }
  private async upload(s: RecordState, i: Input) {
    check(i.offset === s.size && typeof i.data === "string");
    // Uint8Array.from(string) materializes millions of individual characters.
    const decoded = atob(i.data);
    const bytes = new Uint8Array(decoded.length);
    for (let n = 0; n < decoded.length; n++) bytes[n] = decoded.charCodeAt(n);
    check(
      bytes.length &&
        bytes.length <= 4 << 20 &&
        s.size + bytes.length <= maxBytes,
    );
    // Rewriting the same offset after a lost write receipt is safe.
    await this.exec(
      [
        "dd",
        "of=/root/agentctl.part",
        "bs=64K",
        "oflag=seek_bytes",
        "seek=" + s.size,
      ],
      { stdin: new Response(bytes).body! },
    );
    return this.save({ ...s, size: s.size + bytes.length });
  }
  private async bootstrap(s: RecordState, i: Input) {
    check(
      i.size > 0 &&
        s.size === i.size &&
        /^[0-9a-f]{64}$/.test(i.sha256) &&
        i.nonce &&
        i.port === 8765,
    );
    const api = new URL(i.api);
    check(
      api.protocol === "https:" &&
        !api.username &&
        !api.password &&
        !api.search &&
        !api.hash,
    );
    await this.exec([
      "curl",
      "--silent",
      "--max-time",
      "10",
      "-o",
      "/dev/null",
      api.href,
    ]);
    await this.exec(["sha256sum", "-c", "-"], {
      stdin: new Response(i.sha256 + "  /root/agentctl.part\n").body!,
    });
    await this.exec(["chmod", "700", "/root/agentctl.part"]);
    await this.exec(["mv", "/root/agentctl.part", "/usr/local/bin/agentctl"]);
    check(Date.now() < s.expires);
    await this.save({ ...s, phase: "starting" });
    await this.container.exec(["/usr/local/bin/agentctl"], {
      env: {
        AGENTCTL_BOOTSTRAP_NONCE: i.nonce,
        AGENTCTL_PORT: String(i.port),
        AGENTCTL_LISTEN_HOST: "0.0.0.0",
        AGENTCTL_INSTANCE_PORT_BASE: "41001",
        AGENTCTL_INSTANCE_PORT_MAX: "41100",
        HOME: "/root",
      },
      cwd: "/workspace",
      stdout: "ignore",
      stderr: "ignore",
    });
    await this.exec([
      "curl",
      "--silent",
      "--retry",
      "10",
      "--retry-delay",
      "1",
      "--retry-connrefused",
      "--max-time",
      "2",
      "-o",
      "/dev/null",
      "http://127.0.0.1:8765/health",
    ]);
    return this.save({ ...s, port: i.port, phase: "ready" });
  }
}
