# ESP32 tools

Host tools for an owner-configured ESP32 serial device. They run `esptool` 5.x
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

> No `esp32_flash`/`esp32_reset` tool is registered. Flashing is unconditionally
> blocked until the E1.02 authorization design; the flash-manifest verifier is
> retained only as exported groundwork and is not wired to any tool.

## Configuration

```yaml
- id: esp32-tools
  name: '@sa100/dsh-esp32'
  config:
    device: /dev/serial/by-id/usb-<VENDOR>_<PRODUCT>-if00-port0
```

Set `device` to a stable `/dev/serial/by-id/…` path (fallback `/dev/serial/by-path/…`);
never a bare `/dev/ttyUSB*`. The model may only select devices from the owner
allowlist, and every device must resolve canonically to a serial TTY under
`/dev`.

## Security

- Device allowlist + canonical `/dev` path + serial-TTY type check.
- Cross-process lock via `flock -F -n -x` (kernel-released, no stale state, no
  lock-file deletion); BUSY on contention; fail-closed on disconnect.
- No shell string, no arbitrary argv, no arbitrary device.
- Trusted executables; children run in a temp cwd with a minimal env (no
  `PYTHONPATH`); monitor uses `python3 -I`.
- Bounded output accumulation; esptool diagnostics MAC-redacted.

## License

MIT
