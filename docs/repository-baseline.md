# Cloudflare plugin baseline

The package ID is `kandev-plugin-cloudflare`. The manifest uses API v2 and declares
one provider, `sandbox`, with contract version 1. Kandev renders the settings,
profile editor and task picker. The package contains the manifest, checksums and
five host executables. The [Worker](../worker/README.md) runs separately.

Use the [build and verification instructions](../README.md#build-and-verify).
The public Go and npm SDK versions are both 0.1.0. The plugin requires Kandev
0.109.0 for retained environments. The packaging tools use the independent
revision in [the tooling pin](../.kandev-tooling-ref).

The [SDK migration report](sdk-migration-validation.md) and its browser data
describe the original demo at the time of migration. The old action, webhook,
settings and UI bundle are outside the Cloudflare package. The examples under
`recipes/` remain independent development fixtures.
