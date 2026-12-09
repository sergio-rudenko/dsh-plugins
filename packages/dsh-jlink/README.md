# @sa100/dsh-jlink

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) Host bundle with two model
tools for a SEGGER J-Link probe:

- `jlink_flash` — flash a `.hex`, `.elf`, or `.bin` through `JLinkExe`;
- `jlink_rtt` — capture RTT through a `JLinkGDBServerCLExe` RTT telnet port.

The tools spawn the J-Link binaries from the DSH Host directly. They do not use the
bash tool, so `/dev/bus/usb` access and sandbox-escalation approvals are not involved.
They accept no shell string: every argument is validated before spawning.

The plugin is installed into a DSH **profile**, so it is available in every workspace
and every session of that profile — it is not tied to a project directory.

## Requirements

- DSH `>= 0.2.0` (`engines.dsh`).
- SEGGER J-Link software on the DSH Host, with `JLinkExe` and
  `JLinkGDBServerCLExe` on the Host process `PATH` (or absolute paths in the config).
- The probe connected to the machine that runs the DSH Host (not the workspace
  machine, when a remote filesystem is used).

## Install

From the Web **Plugins** page choose **Add plugin** and pass one of the specs below,
or install with the agent's `plugin_manager` tool
(`install_bundle target=<spec>`), or from a terminal:

```bash
dsh plugin --profile web add @sa100/dsh-jlink@0.1.0
```

| Channel | Spec |
| --- | --- |
| npm | `@sa100/dsh-jlink@0.1.0` |
| Git, pinned to a commit | `git+https://github.com/sergio-rudenko/dsh-plugins.git#<40-hex-commit>&path:/packages/dsh-jlink` |
| Local checkout (development only) | absolute path to this directory |

A local path is installed as a link to the checkout, so the plugin moves with that
directory. Use the npm or Git spec for a stable installation.

### `spawn pnpm ENOENT` on install

The DSH Host runs `pnpm` itself for plugin operations, so `pnpm` must be on the Host
process `PATH` (a `npx`-launched DSH does not provide it). Enable the Node shim and retry:

```bash
corepack enable pnpm
```

Restart `dsh web` if the Host was started before the shim existed.

## Configuration

The bundle row accepts profile-wide defaults; every tool call may override them.

```yaml
- id: jlink-tools
  name: '@sa100/dsh-jlink'
  config:
    device: STM32F091RC
    serial: '771385414'
    interface: SWD
    speedKhz: 4000
    jlinkExe: JLinkExe
    gdbServer: JLinkGDBServerCLExe
```

| Field | Default | Meaning |
| --- | --- | --- |
| `device` | none | J-Link device name; pass it per call when projects differ. |
| `serial` | first probe | J-Link USB serial number. |
| `interface` | `SWD` | `SWD` or `JTAG`. |
| `speedKhz` | `4000` | Interface speed. |
| `jlinkExe` | `JLinkExe` | Commander executable. |
| `gdbServer` | `JLinkGDBServerCLExe` | GDB server executable. |

Because the configuration is profile-wide, keep project-specific values out of it and
pass `device`/`serial` per call (the agent can read them from the project's `AGENTS.md`
or a `jlink.config.json` in the workspace root).

## jlink_flash

Required: `firmware` (relative to the session cwd, or absolute).
Optional: `device`, `serial`, `interface`, `speedKhz`, `erase` (default true),
`reset` (default true), `run` (default true), and `address` for `.bin`.

It writes a temporary J-Link commander script, runs `JLinkExe` with `-ExitOnError`,
and returns the exit code plus the output tail.

## jlink_rtt

Starts a GDB server with an RTT telnet port, reads that port over plain TCP,
captures output for `durationMs` (default 5000, max 60000), then stops the server.
The server uses `-noreset -nohalt`, so the target keeps running.

Optional: `device`, `serial`, `interface`, `speedKhz`, `durationMs`, `port`.
With no `port`, the tool allocates a free TCP port.

## Security

These tools are deliberately outside the DSH sandbox. They are limited to the two
operations above, validate device/serial/firmware/address, and never expose arbitrary
commands. Install only in profiles where the agent may flash the connected target.

## License

MIT
