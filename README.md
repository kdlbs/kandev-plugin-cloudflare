# Cloudflare Sandbox for Kandev

Run a Kandev task in a temporary Linux workspace on Cloudflare. The plugin adds one executor to Kandev 0.109.0 or later. Use the existing task picker, terminal, file browser and Git tools. The plugin has no sidebar page, public webhook, preview or embedded editor.

**Before you start**, use a dedicated Worker and an isolated Kandev installation for your first test. Cloudflare Containers can incur charges. The plugin has passed local tests. A full Kandev task on Cloudflare still needs verification.

## Install

1. Set `githubCredentialBroker.publicBaseUrl` or `KANDEV_GITHUB_CREDENTIAL_BROKER_PUBLIC_BASE_URL` to the HTTPS base URL of your Kandev host. The container needs outbound access to that host, the Git server and the agent service. A loopback URL will fail.
2. Follow the [Worker setup](worker/README.md). Check that its image includes the CLI for your agent. Store the generated Worker secret securely.
3. In **Settings > Plugins**, install `kandev-plugin-cloudflare-0.1.0.tar.gz`. The plugin and the Worker are separate. Installing the plugin does not deploy the Worker. An existing installation named Template has a different ID and keeps its settings.
4. Open **Cloudflare Sandbox**. Set **Worker URL** to the Worker origin, for example `https://sandbox.example.org`. Omit paths and trailing slashes.
5. In **Worker token**, enter the same origin, a `#` and the raw Worker secret. For example, use `https://sandbox.example.org#YOUR_SECRET`. Save the settings. This format binds the secret to the specified origin. Never enter a Cloudflare account token.
6. In **Settings > Executors**, add a Cloudflare Sandbox profile. Enter a name and a lifetime of 1 to 360 minutes. Saving the profile checks the credentials without starting a container.
7. Select that profile in **New task**. Use a disposable repository for the first run. Give the agent access only to the required credentials and repositories. Kandev sends the selected credentials to the remote environment.

## Keep or remove a workspace

**Stop** ends the agent. The sandbox can keep running and incur charges. Reconnect before the original expiry time to use the same workspace. Reconnection does not extend its lifetime.

Push any work you need to keep before you archive the task. Archiving requests cleanup. Expiry or container loss removes local files, including unpushed commits. The plugin cannot restore a lost workspace.

Confirm cleanup before disabling the plugin, changing its Worker URL or removing the Worker. If a cleanup request times out, check the container in Cloudflare and retry cleanup through Kandev. A timeout alone does not confirm deletion.

## Troubleshooting

- **Profile rejected**. Check the lifetime, HTTPS origin, certificate, Worker deployment and secret. After secret rotation, update the masked field with the same origin and the new secret.
- **Launch failed**. Check outbound HTTPS, access to the Kandev API and the Linux amd64 runtime. Verify that the agent CLI is installed and that repository access works.
- **Cannot reconnect**. Check expiry and the original deployment. The Worker must accept WebSocket upgrades and pass the Kandev authorization header. A changed deployment cannot manage the original sandbox.

## Build and verify

Use Go 1.26 and Node 24. From this repository, run the following commands.

```sh
npm ci --ignore-scripts
make check-format vet test sdk-check build
go test -race ./server/...
npm ci --prefix worker --ignore-scripts
npm --prefix worker run typecheck
npm --prefix worker test
npm --prefix worker run build
```

Packaging uses a separate checkout of [Kandev](https://github.com/kdlbs/kandev) at the commit in `.kandev-tooling-ref`. Include both `apps/backend` and `pluginsdk`.

```sh
make package-worker
make verify-package KANDEV_TOOLING="$(cd ../kandev-tooling/apps/backend && pwd)"
node scripts/stable-host-smoke.mjs --version 0.109.0 --package "$(make -s package-file)"
```

Extract the Worker source archive in an empty directory. Use the full repository for plugin builds and the installation test.

The installation test requires Linux x64, GitHub CLI access to releases, Chromium dependencies, OpenSSL, iproute2 and permission to create user and network namespaces. It verifies the host checksum and installs the package in a temporary host. It checks desktop and phone layouts with a local HTTPS Worker substitute. Screenshots and the verified runtime stay in `.build/`.

## Test a dedicated Cloudflare deployment

**This test starts billable containers.** Run it only with authorization. First run the installation test above. Set `WORKER_URL` to the dedicated origin, `WORKER_TOKEN` to the raw Worker secret and `KANDEV_API_URL` to the reachable HTTPS API URL, including `/api/v1`. Supply the secret through a protected environment.

```sh
KANDEV_CLOUDFLARE_LIVE=1 node scripts/cloudflare-live.mjs --package "$(make -s package-file)"
```

This checks Worker admission, runtime transfer, authentication, instance routing, reattachment, cleanup and expiry. It prints operation IDs for cleanup checks. If it fails, verify that each container has stopped.

Then run a Kandev task on the test deployment. Send a prompt. Write a file in the terminal and check it in the file browser and Git. Wait more than a minute for a fresh connection lease. Restart the test host and reconnect. Repeat after **Stop**. Check that the file, sandbox ID and expiry stay the same. Archive the task and confirm removal independently in Cloudflare.
