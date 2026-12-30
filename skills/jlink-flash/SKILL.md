---
name: jlink-flash
description: Use the DSH jlink_flash tool for an explicitly configured J-Link probe and firmware artifact.
---

# J-Link flash

## Required local configuration gate

Before any operation with hardware, check for `AGENTS.local.md` at the root of
the current working repository and verify that it contains every parameter
needed for this operation. Never create or repair this file yourself.

For `jlink_flash`, the owner must provide an unambiguous, non-placeholder:
`device`, `serial`, `interface` (`SWD` or `JTAG`), `speedKhz`, exact `firmware`
path, and explicit `erase`, `reset`, and `run` values. For a `.bin`, also require
`address`. If any value is missing, ambiguous, or a placeholder:

1. Tell the user exactly which values are missing or ambiguous.
2. Point to `AGENTS.local.example.md`.
3. Ask the user to create or fill `AGENTS.local.md` from that example.
4. Stop all hardware work until the user confirms the configuration is ready.

Do not guess, borrow values from another repository/session/example, discover a
probe, select the first probe, or work around missing configuration with shell,
`JLinkExe`, or another utility. Do not request elevated permissions to bypass
this gate. Software-only inspection and host tests may continue; hardware work
must be reported **NOT RUN**.

## Tool and arguments

Use the installed `@sa100/dsh-jlink` bundle's `jlink_flash` tool. Its API is:

```text
jlink_flash(
  firmware="<exact owner-configured artifact path>",
  device="<exact J-Link device name>",
  serial="<exact numeric USB serial>",
  interface="<SWD or JTAG>",
  speedKhz=<owner-configured integer>,
  erase=<owner-configured boolean>,
  reset=<owner-configured boolean>,
  run=<owner-configured boolean>,
  address="<owner-configured address; required only for .bin>"
)
```

`firmware` must end in `.hex`, `.elf`, or `.bin`; `address` is required for
`.bin`. The tool otherwise has defaults, but this skill requires passing the
local configuration explicitly, including `serial` (the plugin otherwise may
choose the first probe) and the operation booleans (erase/reset/run defaults are
not a substitute for the owner's intent).

## Verify and handle errors

- Accept success only when the tool returns `ok=true` and the output indicates
  successful script processing. A successful tool result is not independent
  validation of firmware behavior.
- On `ok=false`, argument rejection, timeout, or connection error, report the
  exact safe error and stop; do not retry with a different device/serial or
  altered erase/reset/run values unless the owner updates local configuration.
- Never run simultaneous operations against the same probe. Do not infer that a
  flash succeeded from an earlier log or a different project.

## Safety and limitations

This operation writes target flash and can erase/reset/start the target. Confirm
the explicit local configuration and the requested operation before calling the
tool. The plugin validates arguments and runs a fixed J-Link command script, but
it does not provide a cross-process probe lock, artifact hash authorization, or
project-specific recovery plan. Follow the repository's hardware safety and
backup requirements. Never substitute a shell command or manual J-Link utility.
