---
name: esp32-tools
description: Use the DSH ESP32 chip-info and bounded serial-monitor tools with explicit owner-configured device arguments.
---

# ESP32 tools

## Required local configuration gate

Before any operation with hardware, check for `AGENTS.local.md` at the root of
the current working repository and verify that it contains every parameter
needed for this operation. Never create or repair this file yourself.

For either tool, the owner must provide an unambiguous, non-placeholder
`device`. For `esp32_monitor`, also require the intended `baud` and
`durationMs` (100–60000). If any required value is missing, ambiguous, or a
placeholder:

1. Tell the user exactly which values are missing or ambiguous.
2. Point to `AGENTS.local.example.md`.
3. Ask the user to create or fill `AGENTS.local.md` from that example.
4. Stop all hardware work until the user confirms the configuration is ready.

Do not guess, borrow values from another repository/session/example, discover or
select a device, or work around missing configuration with shell, `esptool`,
Python, `screen`, or another utility. Do not request elevated permissions to
bypass this gate. Software-only inspection and host tests may continue; hardware
work must be reported **NOT RUN**.

## Device naming and API

Prefer an owner-verified stable `/dev/serial/by-id/...` path. If unavailable, an
owner may explicitly configure `/dev/serial/by-path/...` (which identifies a
USB connection path, not necessarily a board). Never substitute a guessed
`/dev/ttyUSB*`, `/dev/ttyACM*`, or another port. The plugin requires an explicit
`device` argument on every call; there is no global default, allowlist, or
automatic selection. It resolves the canonical path under `/dev` and requires a
serial-TTY device.

Use the installed `@sa100/dsh-esp32` bundle only through these tools:

```text
esp32_chip_info(device="<exact owner-configured /dev/serial/... path>")

esp32_monitor(
  device="<exact owner-configured /dev/serial/... path>",
  baud=<owner-configured integer>,
  durationMs=<owner-configured integer, 100–60000>
)
```

`esp32_chip_info` calls esptool `chip-id` and `flash-id`. It does not write flash
or eFuse and redacts MAC addresses, but it resets the MCU into the bootloader
stub, so it is not read-only with respect to runtime. `esp32_monitor` uses an
isolated Python helper and captures bounded serial output; serial output is
arbitrary and is **not** secret-redacted. It may affect UART control lines.

## Verify and handle errors

- Accept chip information only when the tool returns `ok=true`; note that this
  does not establish runtime behavior or prove the board remained in its prior
  state.
- Accept a monitor capture only when `ok=true`; empty output can simply mean no
  bytes arrived during the requested window.
- On missing/invalid/disconnected device, BUSY, timeout, or `ok=false`, report
  the safe error and stop. Do not substitute another port or retry on another
  device without an owner update to local configuration.
- Keep serial output private unless the owner confirms it contains no secrets.

## Scope and safety

Only `esp32_chip_info` and `esp32_monitor` are registered. Flash and reset tools
are unavailable. Do not use shell, `esptool`, Python, or any other utility to
perform operations the DSH tools do not expose. The plugin uses an OS-level
`flock` lock per canonical device for each child operation; concurrent access by
unrelated tools is not coordinated. Respect project-specific backup, cabling,
and one-device-at-a-time requirements.
