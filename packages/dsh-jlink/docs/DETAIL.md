# J-Link tools

Host tools for a SEGGER J-Link probe. They run the J-Link binaries directly, so
the DSH bash sandbox and its one-shot approval prompt are not involved.

## Tools

### `jlink_flash`

Flash a `.hex`, `.elf`, or `.bin` file with `JLinkExe`.

Required: `firmware` (path relative to the session cwd, or absolute).
Optional: `device`, `serial`, `interface`, `speedKhz`, `erase`, `reset`,
`run`, and `address` (required for `.bin`).

The tool writes a temporary J-Link commander script, runs it with
`-ExitOnError`, and returns the exit code plus the output tail. It does not
accept arbitrary shell commands.

### `jlink_rtt`

Start a J-Link GDB server with an RTT telnet port and read that port over
plain TCP. Capture output for `durationMs`, then stop the server.

The server always uses `-noreset -nohalt`, so a running target keeps running.
Optional: `device`, `serial`, `interface`, `speedKhz`, `durationMs`, `port`.
Without `port`, a free TCP port is allocated; an explicit port must be free.
`JLinkRTTClient` is not used.

## Configuration

The bundle config can supply defaults:

```yaml
- id: jlink-tools
  name: '@sa100/dsh-jlink'
  config:
    device: STM32F091RC
    serial: '771385414'
    speedKhz: 4000
```

## Security

These tools run unsandboxed because J-Link needs `/dev/bus/usb`. They are
restricted to the two J-Link operations above; they never pass a shell string
and never expose arbitrary commands. Firmware paths are validated by extension
and existence. Only install this bundle in profiles where the agent is trusted
to flash the connected target.
