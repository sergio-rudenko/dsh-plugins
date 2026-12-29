# ESP32 tools

Host tools for an owner-configured ESP32 serial device. They run `esptool` 5.x
(dashed subcommands) and a fixed, isolated Python helper directly on the DSH
Host, so the DSH bash sandbox — which denies opening `/dev/ttyUSB*` — and its
one-shot approval prompt are not involved.

## Tools

### `esp32_chip_info`

`esptool chip-id` + `flash-id`. Read-only for flash/eFuse; the MAC address is
always redacted.

### `esp32_monitor`

Bounded-time serial console capture (`durationMs` 100–60000, `baud`). The
helper runs with `python3 -I` in a sanitized environment and a temp working
directory, so workspace `serial.py`/`PYTHONPATH` cannot shadow `pyserial`.
Output is tail-capped and not secret-redacted.

### `esp32_reset`

`esptool run` — re-enter the running application. No flash/eFuse write.

### `esp32_flash`

Flashes an **owner-authored manifest** (segments with `sha256`/`size`/`offset`),
verified against `config.artifactRoots`, via a single `esptool write-flash`.
Disabled until `config.allowFlash=true`. Never `erase-flash`/`--erase-all`/
`--verify`/eFuse.

## Configuration

```yaml
- id: esp32-tools
  name: '@sa100/dsh-esp32'
  config:
    device: /dev/serial/by-id/usb-<VENDOR>_<PRODUCT>-if00-port0
    allowFlash: false
    artifactRoots: []
```

Set `device` to a stable `/dev/serial/by-id/…` path (fallback `/dev/serial/by-path/…`);
never a bare `/dev/ttyUSB*`. The model may only select devices from the owner
allowlist, and every device must resolve to a serial TTY under `/dev`.

## Security

- Device allowlist + serial-TTY type check + canonical path on every call.
- No shell string, no arbitrary argv, no arbitrary device or file/offset.
- Trusted executables; children run in a temp cwd with a minimal env (no
  `PYTHONPATH`); monitor uses `python3 -I`.
- Cross-process lock keyed by canonical device path, released only after the
  child fully exits; BUSY on contention; stale locks reclaimed.
- Bounded output accumulation; esptool diagnostics MAC-redacted.

## License

MIT
