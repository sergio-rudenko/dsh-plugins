# @sa100/dsh-esp32

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) Host bundle with two
model tools for an owner-configured ESP32 serial device:

- `esp32_chip_info` — chip and flash identity via `esptool`, MAC always redacted;
- `esp32_monitor` — bounded-time serial console capture (isolated Python helper).

The tools spawn `esptool` (and a fixed Python helper for the monitor) from the
DSH Host with a sanitized environment and a controlled temp working directory.
They do not use the bash tool, so `/dev/ttyUSB*` access and sandbox-escalation
approvals are not involved. They accept no shell string: every argument is
validated before spawning.

The plugin is installed into a DSH **profile**, so it is available in every
workspace and every session of that profile.

> **Flashing is unconditionally blocked.** No `esp32_flash`/`esp32_reset` tool is
> registered on this stage. The flash-manifest verifier is retained only as
> exported groundwork for the E1.02 authorization design and is not wired to any
> tool; the final flash-authorization mechanism is deferred to E1.02.

## Requirements

- DSH `^0.3.0-rc.5` (`engines.dsh`).
- `esptool` **5.x** on the DSH Host `PATH` (dashed subcommands `chip-id`/
  `flash-id`; the removed `--verify` flag is never passed).
- Python 3 with `pyserial`.
- `flock` (util-linux) on the DSH Host `PATH`.

Check dependencies without touching the device:

```bash
command -v esptool python3 flock
esptool version
python3 -I -c "import serial; print(serial.__version__)"
```

## Install

From the Web **Plugins** page choose **Add plugin**, or from a terminal:

```bash
corepack enable pnpm    # once, so the Host can run pnpm for plugin operations

dsh plugin --profile web add \
  "git+https://github.com/sergio-rudenko/dsh-plugins.git#<40-hex-commit>&path:/packages/dsh-esp32"
```

Pin `<40-hex-commit>` to the reviewed commit. The package is not published to
npm; do not use an unpinned `@sa100/dsh-esp32` spec.

## Configuration

After install, set the bundle row config (row `id: esp32-tools`) as an override
in the profile patch `~/.dsh/profiles/web/cordis.patch.yml`, or via the Plugins
page settings for that row; then restart `dsh web` so the row recomposes:

```yaml
- id: esp32-tools
  name: '@sa100/dsh-esp32'
  config:
    device: /dev/serial/by-id/usb-<VENDOR>_<PRODUCT>-if00-port0
    allowedDevices: []
    esptool: esptool
    python: python3
    flock: flock
    baud: 115200
    monitorMaxBytes: 65536
    maxOutputBytes: 65536
    chip: esp32p4
    lockDir: /tmp
```

| Field | Default | Meaning |
| --- | --- | --- |
| `device` | none | Primary allowed device path (**required**). |
| `allowedDevices` | `[]` | Additional allowed device paths; the model may only choose among these. |
| `esptool` | `esptool` | esptool executable: absolute path or bare command name. |
| `python` | `python3` | Python 3 executable (must have `pyserial`). |
| `flock` | `flock` | flock executable: absolute path or bare command name. |
| `baud` | `115200` | Serial console baud. |
| `monitorMaxBytes` | `65536` | Cap on captured monitor bytes (256–10485760). |
| `maxOutputBytes` | `65536` | Bounded accumulation cap for any child output (256–10485760). |
| `chip` | none | Optional `--chip` override (e.g. `esp32p4`); unset for auto-detect. |
| `lockDir` | `/tmp` | Directory for cross-process lock files (absolute). |

### Choosing a stable device name

- Preferred: `ls -l /dev/serial/by-id/` — stable across reconnects (tied to the
  USB device identity). Use the full by-id symlink as `device`.
- Fallback: `ls -l /dev/serial/by-path/` — stable per physical USB port/hub
  path, but not tied to board identity.
- Do not use a bare `/dev/ttyUSB*`: its number changes on reconnect. The plugin
  never auto-substitutes `ttyUSB*` and never probes arbitrary devices.

`device` must be an absolute path under `/dev`, resolve (canonically) to a
serial TTY node under `/dev` (`ttyUSB*`, `ttyACM*`, `ttyS*`, `ttyAMA*`), and be
in the owner allowlist. A disconnected or renumbered device is refused.

## Tools

### `esp32_chip_info`

Runs `esptool --port <device> chip-id` and `flash-id`. No flash or eFuse write;
the MAC is always redacted. **Note:** identifying the chip resets the MCU into
the bootloader stub, so this is not read-only with respect to the running
application.

### `esp32_monitor`

Opens the port exclusively and captures console output for `durationMs`
(default 5000, max 60000) at `baud` (default 115200). The helper runs with
`python3 -I` and a sanitized environment, so a `serial.py` or `PYTHONPATH` in
the session workspace cannot shadow `pyserial`. Output is tail-capped and
**not** secret-redacted (a serial console can carry arbitrary data).

## Security model

- **Device allowlist + canonical path.** The model can only pick from
  `config.device`/`config.allowedDevices`; the resolved path must be under
  `/dev` (canonically), be a serial TTY, and match the allowlist.
- **Cross-process lock (flock).** Every child is wrapped in
  `flock -F -n -x -E 66 <lockfile>`, so the lock is held by the process
  performing the operation and released by the kernel when it exits (normal,
  timeout, abort, or crash). No lock file is ever deleted, so there is no
  stale-recovery race. Contention fails closed with a BUSY result (exit 66).
  Third-party tools outside this protocol are not coordinated.
- **No shell / no arbitrary argv.** Children are spawned with argv arrays built
  from validated inputs.
- **Trusted boundary.** `esptool`/`python`/`flock` must be absolute paths or bare
  command names; children run in a fresh temp working directory with a minimal
  environment (`PATH`/`HOME`/`LANG`/`TMPDIR`, no `PYTHONPATH`).
- **Bounded output.** Child stdout/stderr accumulation is bounded and
  tail-capped; esptool diagnostics are MAC-redacted.

## Tests

```bash
node --check index.js
node --test test/esp32.test.mjs
```

16 tests, hardware-independent where possible: device allowlist/alias/canonical
path via injected `realpath`/`stat` fixtures, flock contention (8 parallel
processes → exactly one grant) and holder-crash release, strict mock `esptool`
argv validity + MAC redaction across stdout/stderr, `maxOutputBytes`/`monitorMaxBytes`
validation, monitor isolated env (`-I`, no `PYTHONPATH` leak) and output cap, and
manifest groundwork. Two tests use real `pyserial`; they skip cleanly when
`pyserial` or `pty` is unavailable. Real flashing is **NOT RUN** (blocked by
design).

## Disable / rollback

```bash
dsh plugin --profile web remove @sa100/dsh-esp32
```

## License

MIT
