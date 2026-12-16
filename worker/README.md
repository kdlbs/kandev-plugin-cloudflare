# Sandbox Worker

This Worker requires a paid Cloudflare account with Containers and a local Docker build engine.
Use a dedicated deployment and a unique secret for each Kandev installation.
The Worker can start billable Linux containers. Configure account limits before use.

1. Run `npm ci --ignore-scripts` in this directory with Node 24.
2. Run `npm run typecheck && npm test && npm run build`.
3. Review the image and network access. The image includes Node, Git, Python and shell tools.
   Install any extra agent CLI that your selected profile requires in the Dockerfile.
4. Sign in with `npx wrangler login`. Check the image with `npx wrangler deploy --dry-run`.
5. When ready to incur charges, run `npx wrangler deploy`. The Worker rejects requests until configured.
   Generate a random secret with `openssl rand -hex 32`. Store it in a password manager.
   Run `npx wrangler secret put WORKER_TOKEN` and paste the secret at the prompt.

Use the deployment's HTTPS origin and the same secret in the [plugin settings](../README.md).
Keep the Durable Object namespace and Worker origin stable. Clean up all tasks before removing either.
Rotate by replacing the Worker secret and updating Kandev at the same origin. Existing leases can fail during rotation.

## Private protocol

The plugin posts JSON to `/__kandev/v1/<operation>` with the Worker bearer token.
Only `check` returns the protocol version and deployment ID without contacting a sandbox.
Other calls require that ID, a SHA-256 operation key and a decimal ownership generation.
`admit` also takes the input digest, runtime ID and lifetime in minutes.
`recover` resolves that key and fences late admission on absence.
All remaining calls require the returned handle.

- `chunk` appends at the expected byte offset. Each base64 payload carries up to 4 MiB.
- `start` checks the total size, SHA-256, API connectivity and control port. The nonce is transient.
- `inspect` and `attach` never start a replacement. Attach checks the original runtime.
- `lease` signs a port-specific credential for at most 60 seconds. Runtime traffic uses
  `X-Kandev-Sandbox-Lease` and retains Kandev authentication.
- `destroy` confirms loss of compute. The object retains a terminal record to prevent duplicate starts.

The Worker rejects invalid credentials and deployment mismatches. Treat an unavailable response
as an unknown outcome. Retry recovery with the original operation key.
