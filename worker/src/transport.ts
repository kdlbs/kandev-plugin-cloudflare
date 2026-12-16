import type { RecordState } from "./sandbox.ts";

const utf8 = new TextEncoder();
export const leaseHeader = "X-Kandev-Sandbox-Lease";
export type Lease = Pick<
  RecordState,
  "key" | "generation" | "handle" | "expires"
> & { port: number };

async function hmac(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    utf8.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function authorize(header: string | null, secret: string) {
  if (!secret || secret.length < 32 || !header || header.length > 1024)
    return false;
  const key = await hmac(secret);
  const proof = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8.encode("Bearer " + secret),
  );
  return crypto.subtle.verify("HMAC", key, proof, utf8.encode(header));
}

export async function sign(
  secret: string,
  { key, handle, generation, port, expires }: Lease,
) {
  const payload = btoa(
    JSON.stringify({ key, handle, generation, port, expires }),
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmac(secret),
    utf8.encode(payload),
  );
  return (
    payload + "." + btoa(String.fromCharCode(...new Uint8Array(signature)))
  );
}

export async function verify(
  secret: string,
  token: string | null,
): Promise<Lease | null> {
  if (!secret || secret.length < 32 || !token || token.length > 2048)
    return null;
  try {
    const [payload, mac, ...rest] = token.split(".");
    const bytes = Uint8Array.from(atob(mac), (c) => c.charCodeAt(0));
    if (
      rest.length ||
      !(await crypto.subtle.verify(
        "HMAC",
        await hmac(secret),
        bytes,
        utf8.encode(payload),
      ))
    )
      return null;
    const lease = JSON.parse(atob(payload));
    return lease.expires > Date.now() ? lease : null;
  } catch {
    return null;
  }
}

export function forward(
  container: Container,
  state: RecordState | undefined,
  lease: Lease,
  request: Request,
) {
  if (
    !state ||
    !container.running ||
    state.phase !== "ready" ||
    state.expires <= Date.now() ||
    state.key !== lease.key ||
    state.handle !== lease.handle ||
    state.generation !== lease.generation ||
    lease.expires <= Date.now()
  )
    return new Response(null, { status: 403 });
  const proxied = new Request(request);
  proxied.headers.delete(leaseHeader);
  return container.getTcpPort(lease.port).fetch(proxied);
}
