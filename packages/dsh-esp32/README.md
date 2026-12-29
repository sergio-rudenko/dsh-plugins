# @sa100/dsh-esp32

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) Host bundle with four
model tools for an owner-configured ESP32 serial device:

- `esp32_chip_info` — chip and flash identity via `esptool`, MAC always redacted;
- `esp32_monitor` — bounded-time serial console capture (isolated Python helper);
- `esp32_reset` — reset into the running application;
- `esp32_flash` — flash an **owner-authored, verified manifest** (segments with
  `sha256`/`size`/`offset`); disabled until the owner enables it.

The tools spawn `esptool` (and a fixed Python helper for the monitor) from the
DSH Host with a sanitized environment and a controlled temp working directory.
They do not use the bash tool, so `/dev/ttyUSB*` access and sandbox-escalation
approvals are not involved. They accept no shell string: every argument is
validated before spawning.

The plugin is installed into a DSH **profile**, so it is available in every
workspace and every session of that profile.

## Requirements

- DSH `^0.3.0-rc.5` (`engines.dsh`).
- `esptool` **5.x** on the DSH Host `PATH` (or an absolute path in the config).
  v5 uses dashed subcommands (`chip-id`, `flash-id`, `write-flash`); the removed
  `--verify` flag is never passed.
- Python 3 with `pyserial` on the DSH Host `PATH`.
- The ESP32 device connected to the machine that runs the DSH Host.

Check dependencies without touching the device:

```bash
command -v esptool python3
esptool version
python3 -c "import serial; print(serial.__version__)"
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

After install, set the bundle row config. The row is `id: esp32-tools`; add an
override in the profile patch (`~/.dsh/profiles/web/cordis.patch.yml`), or use
the Plugins page settings for the row:

```yaml
- id: esp32-tools
  name: '@sa100/dsh-esp32'
  config:
    device: /dev/serial/by-id/usb-<VENDOR>_<PRODUCT>-if00-port0
    allowedDevices: []
    esptool: esptool
    python: python3
    baud: 115200
    monitorMaxBytes: 65536
    maxOutputBytes: 65536
    allowFlash: false
    artifactRoots: []
    chip: esp32p4
    lockDir: /tmp
```

| Field | Default | Meaning |
| --- | --- | --- |
| `device` | none | Primary allowed device path (**required**). |
| `allowedDevices` | `[]` | Additional allowed device paths; the model may only choose among these. |
| `esptool` | `esptool` | esptool executable: absolute path or bare command name. |
| `python` | `python3` | Python 3 executable (must have `pyserial`). |
| `baud` | `115200` | Serial console baud. |
| `monitorMaxBytes` | `65536` | Cap on captured monitor bytes (256–10485760). |
| `maxOutputBytes` | `65536` | Bounded accumulation cap for any child output. |
| `allowFlash` | `false` | Flash master gate; see below. |
| `artifactRoots` | `[]` | Canonical directories holding the flash manifest + artifacts. |
| `chip` | none | Optional `--chip` override (e.g. `esp32p4`); unset for auto-detect. |
| `lockDir` | `/tmp` | Directory for cross-process device lock files (absolute). |

After changing the config, restart `dsh web` so the row recomposes.

### Choosing a stable device name

- Preferred: `ls -l /dev/serial/by-id/` — stable across reconnects (tied to the
  USB device identity). Use the full by-id symlink as `device`.
- Fallback: `ls -l /dev/serial/by-path/` — stable per physical USB port/hub
  path, but not tied to board identity.
- Do not use a bare `/dev/ttyUSB*`: its number changes on reconnect. The plugin
  never auto-substitutes `ttyUSB*` and never probes arbitrary devices.

`device` must be an absolute path under `/dev`, resolve to a serial TTY node
(`ttyUSB*`, `ttyACM*`, `ttyS*`, `ttyAMA*`), and be in the owner allowlist. A
disconnected or renumbered device is refused.

## Tools

### `esp32_chip_info`

Runs `esptool --port <device> chip-id` and `flash-id`. Read-only for flash and
eFuse (it resets the chip into the bootloader stub to identify it). MAC is
always redacted from the output.

### `esp32_monitor`

Opens the port exclusively and captures console output for `durationMs`
(default 5000, max 60000) at `baud` (default 115200). The Python helper runs
with `python3 -I` (isolated) and a sanitized environment, so a `serial.py` or
`PYTHONPATH` in the session workspace cannot shadow `pyserial`. Output is
tail-capped and **not** secret-redacted: a serial console can carry arbitrary
data.

### `esp32_reset`

Runs `esptool --port <device> run`, re-entering the running application.
Non-destructive: no flash or eFuse write.

### `esp32_flash` (manifest)

Requires `config.allowFlash=true` **and** `config.artifactRoots` set. The model
passes only a `manifest` path; it never chooses a file or an offset. The
manifest is a JSON file the owner authored and placed inside an artifact root:

```json
{
  "segments": [
    { "offset": "0x0", "file": "bootloader.bin", "sha256": "<64-hex>", "size": 12345 },
    { "offset": "0x8000", "file": "partition-table.bin", "sha256": "<64-hex>", "size": 3072 },
    { "offset": "0x10000", "file": "app.bin", "sha256": "<64-hex>", "size": 987654 }
  ]
}
```

For every segment the tool verifies, before flashing:

1. the manifest is a regular file inside an `artifactRoots` directory;
2. each `file` (resolved against the manifest directory) is inside an
   `artifactRoots` directory and is a regular file;
3. `stat.size` equals the declared `size`;
4. the file `sha256` equals the declared `sha256`.

It then runs a single `esptool write-flash <offset> <file> …`. It never passes
`erase-flash`/`--erase-all`/`--verify` and never writes eFuse.

## Security model

- **Device allowlist.** The model can only pick from `config.device` and
  `config.allowedDevices`; the resolved path must be a serial TTY under `/dev`.
- **No shell / no arbitrary argv.** Every child is spawned with an argv array
  built from validated inputs; there is no shell string and no user-supplied
  esptool arguments.
- **Trusted boundary.** `esptool`/`python` must be absolute paths or bare
  command names; children run in a fresh temp working directory (not the agent
  workspace) with a minimal environment (`PATH`/`HOME`/`LANG`/`TMPDIR`, no
  `PYTHONPATH`), and the monitor uses `python3 -I`.
- **Cross-process lock.** A lock file keyed by the canonical device path
  serializes access across every session and every independent Host process.
  It is released only after the child process has fully exited (including on
  timeout/abort); a busy device reports BUSY; stale locks from dead processes
  are reclaimed. Third-party tools outside this protocol are not covered.
- **Bounded output.** Child stdout/stderr accumulation is bounded, and model
  output is tail-capped; esptool diagnostics are MAC-redacted.
- **Flash authorization.** Flash is disabled by default and, when enabled,
  restricted to the exact segments an owner-authored manifest names, verified
  by canonical path, size and sha256.

## Tests

```bash
node --check index.js
node --test test/
```

20 tests: mock `esptool` (argv validity, including rejection of `--verify`/
`erase-*`/underscore subcommands), device allowlist/serial-TTY resolution,
cross-process lock (two Node processes), stale-lock recovery, timeout-waits-
for-close, flash manifest (roots/size/sha256), monitor success/size-cap and
isolated-env. Two tests use real `pyserial`: they skip cleanly when `pyserial`
or `pty` is unavailable in the environment. Real flashing is **NOT RUN**.

## Disable / rollback

```bash
dsh plugin --profile web remove @sa100/dsh-esp32
```

Set `allowFlash: false` to re-lock flashing without removing the bundle.

## License

MIT
