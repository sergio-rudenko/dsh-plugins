# @sa100/dsh-esp32

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) Host bundle with four
model tools for an owner-configured ESP32 serial device:

- `esp32_chip_info` — chip and flash identity via `esptool`, MAC always redacted;
- `esp32_monitor` — bounded-time serial console capture;
- `esp32_reset` — reset into the running application;
- `esp32_flash` — flash one verified artifact at an explicit offset (disabled
  until the owner sets `config.allowFlash=true`).

The tools spawn `esptool` (and a fixed Python helper for the monitor) from the
DSH Host directly. They do not use the bash tool, so `/dev/ttyUSB*` access and
sandbox-escalation approvals are not involved. They accept no shell string:
every argument is validated before spawning.

The plugin is installed into a DSH **profile**, so it is available in every
workspace and every session of that profile — it is not tied to a project
directory.

## Requirements

- DSH `^0.3.0-rc.5` (`engines.dsh`).
- `esptool` 5.x on the DSH Host `PATH` (or an absolute path in the config).
- Python 3 with `pyserial` on the DSH Host `PATH`.
- The ESP32 device connected to the machine that runs the DSH Host.

## Install

From the Web **Plugins** page choose **Add plugin** and pass one of the specs
below, or install with the agent's `plugin_manager` tool
(`install_bundle target=<spec>`), or from a terminal:

```bash
dsh plugin --profile web add git+https://github.com/sergio-rudenko/dsh-plugins.git#<40-hex-commit>&path:/packages/dsh-esp32
```

| Channel | Spec |
| --- | --- |
| Git, pinned to a commit | `git+https://github.com/sergio-rudenko/dsh-plugins.git#<40-hex-commit>&path:/packages/dsh-esp32` |
| Local checkout (development only) | absolute path to this directory |

A local path is installed as a link to the checkout. Use the Git spec for a
stable installation; this package is not yet published to npm.

### `spawn pnpm ENOENT` on install

The DSH Host runs `pnpm` itself for plugin operations, so `pnpm` must be on the
Host process `PATH` (a `npx`-launched DSH does not provide it):

```bash
corepack enable pnpm
```

Restart `dsh web` if the Host was started before the shim existed.

## Configuration

The bundle row accepts profile-wide defaults. Set at least `device`:

```yaml
- id: esp32-tools
  name: '@sa100/dsh-esp32'
  config:
    device: /dev/serial/by-id/usb-<VENDOR>_<PRODUCT>-if00-port0
    allowFlash: false
```

| Field | Default | Meaning |
| --- | --- | --- |
| `device` | none | Primary allowed device path (required). |
| `allowedDevices` | `[]` | Additional allowed device paths. |
| `esptool` | `esptool` | esptool executable. |
| `python` | `python3` | Python 3 with `pyserial`. |
| `baud` | `115200` | Serial console baud. |
| `monitorMaxBytes` | `65536` | Cap on captured monitor bytes. |
| `allowFlash` | `false` | Flash gate; set `true` to authorize flashing. |
| `chip` | none | Optional `--chip` override (e.g. `esp32p4`). |

## Tests

```bash
node --test test/
```

The tests use a mock `esptool` and a real PTY, not a physical device. Real
flash remains `NOT RUN` until the owner authorizes it for a specific session.

## Security

These tools are deliberately outside the DSH sandbox. They are limited to the
four operations above, validate device/firmware/offset, redact the MAC, never
expose arbitrary commands, and serialize access to one device across all
sessions of the Host. Install only in profiles where the agent may talk to the
configured ESP32 device; enable `allowFlash` only when flashing is authorized.

## License

MIT
