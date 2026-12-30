# ESP32 tools

Host tools for an explicitly selected ESP32 serial device. They run `esptool` 5.x
(dashed subcommands) and a fixed, isolated Python helper directly on the DSH
Host, so the DSH bash sandbox — which denies opening `/dev/ttyUSB*` — and its
one-shot approval prompt are not involved.

## Tools

### `esp32_chip_info`

`esptool chip-id` + `flash-id`. No flash/eFuse write; the MAC is always
redacted. Identifying the chip resets the MCU into the bootloader stub, so it is
not read-only with respect to the running application.

### `esp32_monitor`

Bounded-time serial console capture (`durationMs` 100–60000, `baud`). The helper
runs with `python3 -I` in a sanitized environment and a temp working directory.
Output is tail-capped and not secret-redacted.

> No `esp32_flash`/`esp32_reset` tool is registered. Flashing is unavailable in this release; the flash-manifest verifier is
> retained only as exported groundwork and is not wired to any tool.

## Configuration

No bundle device setting, device allowlist, or hand-written
`cordis.patch.yml` entry is required. Every tool call must explicitly pass the
exact path recorded in the project owner’s `AGENTS.local.md` (agent guidance,
not a technical allowlist); no global default,
discovery, or automatic selection exists. Prefer a stable
`/dev/serial/by-id/…` path, falling back to `/dev/serial/by-path/…` when
necessary. The path must resolve canonically to a serial TTY under `/dev`.

```text
esp32_chip_info(device="/dev/serial/by-id/<owner-configured-device>")
esp32_monitor(device="/dev/serial/by-id/<owner-configured-device>", baud=<owner-configured-baud>, durationMs=<owner-configured-durationMs>)
```

## Installation and updates

Use the pnpm version compatible with the existing DSH profile store; do not
change the package manager automatically. Fully restart the DSH Host after any
installation or update, not just the web tab.

## Security

- Explicit required `device` argument + canonical `/dev` path + serial-TTY type check.
- Cross-process lock via `flock -F -n -x` (kernel-released, no stale state, no
  lock-file deletion by the plugin); BUSY on contention. All participating Host
  processes must use the same protected lock directory; keep lock files in
  place while operations run. The lock covers each child process, not the
  complete chip-id/flash-id pair. Device validation is before open; hotplug
  during an operation is not guaranteed to fail closed. Disconnect only
  between operations.
- No shell string or arbitrary argv; the device is not automatically selected.
- Trusted executables; children run in a temp cwd with a minimal env (no
  `PYTHONPATH`); monitor uses `python3 -I`.
- Bounded output accumulation; esptool diagnostics MAC-redacted.

## License

MIT
