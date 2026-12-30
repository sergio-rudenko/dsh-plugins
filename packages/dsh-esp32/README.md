# @sa100/dsh-esp32

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Host bundle with two
model tools for an explicitly selected ESP32 serial device:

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
> registered in this release. The flash-manifest verifier is retained as exported
> groundwork and is not wired to any tool. A future release may add a separately
> reviewed flash-authorization mechanism.

## Requirements

- DSH `^0.3.0-rc.5` (`engines.dsh`).
- `esptool` **5.x** on the DSH Host `PATH` (dashed subcommands `chip-id`/
  `flash-id`; the removed `--verify` flag is never passed).
- Python 3 with `pyserial`.
- `flock` (util-linux) on the DSH Host `PATH`.

Check dependencies without touching the device:

```bash
command -v esptool python3 flock pnpm
pnpm --version
esptool version
python3 -I -c "import serial; print(serial.__version__)"
```

## Install

Use the existing `pnpm` on the DSH Host PATH. Do not switch its version or run
`corepack enable pnpm` automatically. If installation reports
`ERR_PNPM_UNEXPECTED_STORE`, check `pnpm --version` and `pnpm store path` in the
profile directory, and use a pnpm version compatible with the existing store
before retrying. Do not delete the profile or reinstall its other dependencies
just to resolve that mismatch.

For the published release, choose **Add plugin** on the Web Plugins page and
enter `@sa100/dsh-esp32@0.1.0`, or run:

```bash
dsh plugin --profile web add @sa100/dsh-esp32@0.1.0
```

Until the npm release is available, or for a reviewed development revision:

```bash
dsh plugin --profile web add \
  "git+https://github.com/sergio-rudenko/dsh-plugins.git#<40-hex-commit>&path:/packages/dsh-esp32"
```

Activate the bundle in the intended profile. After installing or updating the
bundle, fully stop and restart the DSH Host (not just a browser tab). The old
loaded JavaScript can otherwise remain active, even if the files on disk were
updated. Do not interrupt active hardware operations.

## Configuration

No device allowlist, global device setting, or hand-written
`cordis.patch.yml` entry is required. Executable names and output limits have
safe package defaults; the exact device is always passed to the tool call.
Project-specific device and monitor settings belong in the owner's
`AGENTS.local.md` and are passed directly as tool arguments.

`device` is **not** a bundle setting: provide it explicitly as an argument to
every `esp32_chip_info` and `esp32_monitor` call. No device is discovered or
selected automatically, and no `cordis.patch.yml` device configuration is
needed. Example:

```text
esp32_monitor(device="/dev/serial/by-id/<owner-configured-device>", baud=<owner-configured-baud>, durationMs=<owner-configured-durationMs>)
```

### Choosing a stable device name

- Preferred: `ls -l /dev/serial/by-id/` — stable across reconnects (tied to the
  USB device identity). Use the full by-id symlink as `device`.
- Fallback: `ls -l /dev/serial/by-path/` — stable per physical USB port/hub
  path, but not tied to board identity.
- Do not use a bare `/dev/ttyUSB*`: its number changes on reconnect. The plugin
  never auto-substitutes `ttyUSB*` and never probes arbitrary devices.

The required `device` argument must be an absolute path under `/dev`, resolve
(canonically) to a serial TTY node under `/dev` (`ttyUSB*`, `ttyACM*`, `ttyS*`,
`ttyAMA*`). A missing or invalid path is refused at validation time. A stable symlink is
resolved again on each call, but a disconnect or reuse of its canonical TTY
number between validation and opening is not guaranteed to fail closed. Never
unplug or switch devices during an active operation.
Prefer a stable `/dev/serial/by-id/…` name; use `/dev/serial/by-path/…` only
when appropriate for the local bench. The exact path comes from the project’s
owner-maintained `AGENTS.local.md`, not discovery.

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
**not** secret-redacted (a serial console can carry arbitrary data). Opening
or closing the UART may affect control lines and the running application.

## Security model

- **Explicit device + canonical path.** Every hardware call must provide its
  `device` argument. The resolved path must remain under `/dev` and be a serial
  TTY. There is no allowlist, global device default, or automatic selection;
  project-specific values are supplied by the user from local configuration.
  `AGENTS.local.md` is agent guidance, not a technical authorization boundary;
  the Host tool accepts suitable serial device paths accessible to the Host.
  See the [universal skills](https://github.com/sergio-rudenko/dsh-plugins/tree/main/skills) for the required local
  configuration gate.
- **Cross-process lock (flock).** Every child is wrapped in
  `flock -F -n -x -E 66 <lockfile>`, so the lock is held by the process
  performing the operation and released by the kernel when it exits (normal,
  timeout, abort, or crash). The plugin never deletes lock files, so there is no
  stale-recovery race. Contention fails closed with a BUSY result (exit 66).
  Use the same protected lock directory for all participating Host processes;
  do not delete its lock files while operations are running. The lock is held
  per child process, not across the complete `chip-id` + `flash-id` sequence.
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

18 tests, hardware-independent where possible: explicit device/alias/canonical
path via injected `realpath`/`stat` fixtures, flock contention (8 parallel
processes → exactly one grant), independent locks for different devices,
timeout/abort release and holder-crash release, strict mock `esptool`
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
