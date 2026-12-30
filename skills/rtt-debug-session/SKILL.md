---
name: rtt-debug-session
description: Capture RTT output with jlink_rtt from an explicitly configured probe without resetting or halting the target.
---

# J-Link RTT session

## Required local configuration gate

Before any operation with hardware, check for `AGENTS.local.md` at the root of
the current working repository and verify that it contains every parameter
needed for this operation. Never create or repair this file yourself.

For `jlink_rtt`, the owner must provide unambiguous, non-placeholder `device`,
`serial`, `interface` (`SWD` or `JTAG`), and `speedKhz`. Also require the desired
`durationMs` and, if the owner specifies one, `port`. If any required value is
missing, ambiguous, or a placeholder:

1. Tell the user exactly which values are missing or ambiguous.
2. Point to `AGENTS.local.example.md`.
3. Ask the user to create or fill `AGENTS.local.md` from that example.
4. Stop all hardware work until the user confirms the configuration is ready.

Do not guess, borrow values from another repository/session/example, discover a
probe, select the first probe, or work around missing configuration with shell,
`JLinkGDBServerCLExe`, or another utility. Do not request elevated permissions to
bypass this gate. Software-only inspection and host tests may continue; hardware
work must be reported **NOT RUN**.

## Tool and arguments

Use the installed `@sa100/dsh-jlink` bundle's `jlink_rtt` tool. Its API is:

```text
jlink_rtt(
  device="<exact J-Link device name>",
  serial="<exact numeric USB serial>",
  interface="<SWD or JTAG>",
  speedKhz=<owner-configured integer>,
  durationMs=<owner-configured integer, 100–60000>,
  port=<owner-configured TCP port, only when specified>
)
```

Pass `device` and `serial` every time; omitting `serial` allows the plugin to
choose the first probe. If no `port` is configured, the plugin allocates a free
TCP port; this chooses a TCP port, not hardware. The tool runs
`JLinkGDBServerCLExe` with `-noreset` and `-nohalt`, captures RTT through its
telnet endpoint, and stops the server after the bounded capture.

## Verify and handle errors

- A usable capture requires `ok=true` and non-empty output. Empty output is not
  proof that the target is healthy; check the target's documented RTT setup.
- On `ok=false`, port-in-use, timeout, or connection error, report the safe error
  and stop. Do not switch probes or retry with different settings without an
  owner update to local configuration.
- Do not run simultaneous operations against the same probe. Treat captured
  serial/RTT output as potentially sensitive and do not publish secrets.

## Safety and limitations

The plugin does not intentionally reset or halt the target for RTT capture, but
the plugin provides no cross-process probe lock. Respect project-specific
hardware exclusivity and safety instructions. Do not use `JLinkRTTClient`,
`JLinkGDBServerCLExe`, or other manual utilities as a workaround for missing
configuration or a tool failure.
