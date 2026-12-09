# DSH plugins

DeepSeek Harness (DSH) bundles that are installed once into a DSH **profile** and are
then available in every workspace and session of that profile.

| Package | What it does |
| --- | --- |
| [`@sa100/dsh-jlink`](packages/dsh-jlink) | Flash firmware and capture RTT through a SEGGER J-Link probe without sandbox approvals. |

## Install

### Web UI

**Plugins** → **Add plugin** → paste one of the specs below.

### CLI

```bash
dsh plugin --profile web add @sa100/dsh-jlink@0.1.0
```

### Specs

| Channel | Spec |
| --- | --- |
| npm (recommended) | `@sa100/dsh-jlink@0.1.0` |
| Git, pinned to a commit | `git+https://github.com/sergio-rudenko/dsh-plugins.git#<commit>&path:/packages/dsh-jlink` |
| Tarball | `https://github.com/sergio-rudenko/dsh-plugins/releases/download/dsh-jlink-v0.1.0/sa100-dsh-jlink-0.1.0.tgz` |

The bundled **Discover** page (`@deepseek-ai/dsh-experimental-plugin-market-bundle`,
enable *Custom plugin indexes*) can install the same packages from
[`marketplace/index.json`](marketplace/index.json):

```text
https://sergio-rudenko.github.io/dsh-plugins/marketplace/index.json
```

### `spawn pnpm ENOENT` on install

The DSH Host runs `pnpm` itself for plugin operations, so `pnpm` must be on the Host
process `PATH` (a `npx`-launched DSH does not provide it). Enable the Node shim and retry:

```bash
corepack enable pnpm
```

Restart `dsh web` if the Host was started before the shim existed.

## Development

```bash
pnpm install
dsh plugin --profile web add /absolute/path/to/dsh-plugins/packages/dsh-jlink
```

A directory install links the checkout: edit and restart to test. Remove it with
`dsh plugin --profile web remove @sa100/dsh-jlink`, then install the npm
spec when done.

There is no build step: every bundle is plain ESM `index.js` plus YAML and JSON
resources, so a published package is the same code that runs from a checkout.

## Release a package

1. Bump `version` in the package's `package.json` (SemVer).
2. `pnpm --filter @sa100/dsh-jlink publish --access public`
   (or `pnpm -r publish --access public` for every bumped package).
3. Tag the repository `dsh-jlink-v0.1.0` and create a GitHub release with
   `pnpm --filter @sa100/dsh-jlink pack` output attached for the tarball channel.
4. Add a `versions[]` entry to `marketplace/index.json` with the new version, its
   `publishTimestamp`, and the source (`npm`, or a `git` commit and path).

`engines.dsh` declares the DSH range; installation and profile startup refuse a
package whose range rejects the running DSH, unless the user grants an exact-version
exemption.

## License

MIT — see [LICENSE](LICENSE).
