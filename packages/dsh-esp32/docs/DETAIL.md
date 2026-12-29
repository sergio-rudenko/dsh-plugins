# ESP32 tools

Host tools for an owner-configured ESP32 serial device. They run `esptool`
(and a fixed Python helper for the serial monitor) directly on the DSH Host,
so the DSH bash sandbox — which denies opening `/dev/ttyUSB*` — and its
one-shot approval prompt are not involved.

The tools are deliberately narrow:

- `esp32_chip_info` — chip and flash identity; the MAC address is always redacted;
- `esp32_monitor` — bounded-time serial console capture;
- `esp32_reset` — reset into the running application;
- `esp32_flash` — flash one verified `.bin`/`.hex` at an explicit offset; disabled
  until the owner sets `config.allowFlash=true`.

There is no arbitrary shell, no arbitrary argv, no arbitrary device, and no
`erase-all`/eFuse operation.

## Tools

### `esp32_chip_info`

Runs `esptool --port <device> chip_id` and `flash_id`, strips every line that
contains the word `MAC`, and returns the combined output. It is read-only for
flash and eFuse, but — like every esptool operation — resets the chip into the
bootloader stub to identify it.

### `esp32_monitor`

Opens the port exclusively and captures console output for `durationMs`
(default 5000, max 60000) at `baud` (default 115200). Output is capped by
`config.monitorMaxBytes` (default 65536) and tailed.

### `esp32_reset`

Runs `esptool --port <device> run`, re-entering the running application.
Non-destructive: no flash or eFuse write.

### `esp32_flash`

Runs `esptool --port <device> write_flash <offset> <firmware>` (with optional
`--verify`). Firmware must be `.bin` or `.hex` and a regular file; `offset` is
a decimal or `0x`-prefixed integer. The operation refuses until the owner sets
`config.allowFlash=true`. It never passes `erase_flash`/`--erase-all`.

## Configuration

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
    allowFlash: false
    chip: esp32p4
```

| Field | Default | Meaning |
| --- | --- | --- |
| `device` | none | Primary allowed device path. Required for any call. |
| `allowedDevices` | `[]` | Additional allowed device paths; the model may only choose among these. |
| `esptool` | `esptool` | esptool executable (absolute path when the Host `PATH` lacks it). |
| `python` | `python3` | Python 3 with `pyserial` (used by the monitor). |
| `baud` | `115200` | Serial console baud. |
| `monitorMaxBytes` | `65536` | Cap on captured monitor bytes. |
| `allowFlash` | `false` | Flash gate; set `true` only when flashing is authorized. |
| `chip` | none | Optional `--chip` override (e.g. `esp32p4`); unset for auto-detect. |

## Security

These tools run unsandboxed because the DSH sandbox denies `/dev` character
devices, and the sandbox vocabulary has no narrow per-device grant. They are
limited to the operations above: device paths are checked against the owner's
allowlist and must resolve to a character device under `/dev`; firmware paths
are validated by extension and must be regular files; a process-wide lock
serializes every session of the Host on the same device and releases it on
completion, failure, or cancellation. Only install this bundle in profiles
where the agent is trusted to talk to the configured ESP32 device.

## License

MIT
