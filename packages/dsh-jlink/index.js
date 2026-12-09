import { spawn } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const inject = ['tools', 'workingDirectory']

const DEFAULTS = {
  jlinkExe: 'JLinkExe',
  gdbServer: 'JLinkGDBServerCLExe',
  device: undefined,
  serial: undefined,
  interface: 'SWD',
  speedKhz: 4000,
}

const FLASH_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    output: { type: 'string' },
  },
  required: ['ok', 'summary'],
}

const FLASH_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    firmware: { type: 'string', description: 'Firmware path relative to the session cwd, or absolute.' },
    device: { type: 'string', description: 'J-Link device name; defaults to bundle config.' },
    serial: { type: 'string', description: 'J-Link USB serial; defaults to bundle config or first probe.' },
    interface: { type: 'string', description: 'SWD (default) or JTAG.' },
    speedKhz: { type: 'integer', description: 'Interface speed in kHz (default 4000).' },
    erase: { type: 'boolean', description: 'Erase the target before loading (default true).' },
    reset: { type: 'boolean', description: 'Reset after loading (default true).' },
    run: { type: 'boolean', description: 'Start the target after reset (default true).' },
    address: { type: 'string', description: 'Load address for .bin (e.g. 0x08000000).' },
  },
  required: ['firmware'],
}

const RTT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    device: { type: 'string', description: 'J-Link device name; defaults to bundle config.' },
    serial: { type: 'string', description: 'J-Link USB serial; defaults to bundle config or first probe.' },
    interface: { type: 'string', description: 'SWD (default) or JTAG.' },
    speedKhz: { type: 'integer', description: 'Interface speed in kHz (default 4000).' },
    durationMs: { type: 'integer', description: 'Capture window in ms (default 5000, max 60000).' },
    port: { type: 'integer', description: 'RTT telnet port (default: allocate a free port).' },
  },
}

const RTT_OUTPUT = FLASH_OUTPUT

function argError(message) {
  const error = new Error(message)
  error.name = 'ToolArgsError'
  return error
}

function tail(text, max = 6000) {
  const value = text ?? ''
  return value.length <= max ? value : value.slice(-max)
}

function deviceOf(args, config) {
  const device = args.device ?? config.device
  if (device === undefined || device === '') {
    throw argError('device is required (tool argument or bundle config)')
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(device)) {
    throw argError('device must contain only letters, digits, dot, dash or underscore')
  }
  return device
}

function serialOf(args, config) {
  const serial = args.serial ?? config.serial
  if (serial === undefined || serial === '') return undefined
  if (!/^\d+$/.test(String(serial))) {
    throw argError('serial must be digits only (J-Link USB serial number)')
  }
  return String(serial)
}

function interfaceOf(args, config) {
  const value = String(args.interface ?? config.interface ?? 'SWD').toUpperCase()
  if (value !== 'SWD' && value !== 'JTAG') {
    throw argError('interface must be SWD or JTAG')
  }
  return value
}

function speedOf(args, config) {
  const value = Number(args.speedKhz ?? config.speedKhz ?? 4000)
  if (!Number.isInteger(value) || value < 100 || value > 50000) {
    throw argError('speedKhz must be an integer between 100 and 50000')
  }
  return value
}

async function cwdOf(ctx, exec) {
  if (exec.agent !== undefined) {
    return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  }
  return process.cwd()
}

function runProcess(file, args, { cwd, timeoutMs = 60000, signal } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, out: '', err: String(error?.message ?? error) })
      return
    }

    let out = ''
    let err = ''
    let settled = false
    let timer

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const kill = () => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    const onAbort = () => {
      kill()
      finish({ code: -1, out, err, aborted: true })
    }

    child.stdout.on('data', (chunk) => { out += chunk.toString() })
    child.stderr.on('data', (chunk) => { err += chunk.toString() })
    child.once('error', (error) => {
      finish({ code: -1, out, err: `${err}${String(error?.message ?? error)}` })
    })
    child.once('close', (code) => finish({ code: code ?? -1, out, err }))

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      kill()
      finish({ code: -1, out, err, timedOut: true })
    }, timeoutMs)
  })
}

function commandOkay(result) {
  if (result.code !== 0 || result.timedOut || result.aborted) return false
  const output = `${result.out}\n${result.err}`
  return !/(^|\n)\s*(error|failed|cannot connect|could not)\b/i.test(output)
}

function flashTool(ctx, config) {
  return {
    name: 'jlink_flash',
    description:
      'Flash a .hex, .elf or .bin file through a SEGGER J-Link probe. Runs JLinkExe directly; no sandbox escalation and no arbitrary shell.',
    parameters: FLASH_PARAMETERS,
    output: {
      schema: FLASH_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.output === undefined ? value.summary : `${value.summary}\n${value.output}`,
      }],
    },
    async execute(args, exec) {
      const device = deviceOf(args, config)
      const serial = serialOf(args, config)
      const iface = interfaceOf(args, config)
      const speed = speedOf(args, config)

      const cwd = await cwdOf(ctx, exec)
      const firmware = path.resolve(cwd, args.firmware)
      if (/[\r\n"]/.test(firmware)) {
        throw argError('firmware path must not contain newlines or double quotes')
      }
      const ext = path.extname(firmware).toLowerCase()
      if (!['.hex', '.elf', '.bin'].includes(ext)) {
        throw argError('firmware must end with .hex, .elf or .bin')
      }
      try {
        await access(firmware)
      } catch {
        throw argError(`firmware not found: ${firmware}`)
      }

      const address = args.address
      if (ext === '.bin') {
        if (address === undefined || !/^(0x[0-9a-fA-F]+|\d+)$/.test(address)) {
          throw argError('address is required for .bin and must be a decimal or 0x-prefixed integer')
        }
      }

      const dir = await mkdtemp(path.join(tmpdir(), 'dsh-jlink-'))
      try {
        const script = [
          `device ${device}`,
          `si ${iface}`,
          `speed ${speed}`,
          'connect',
          ...(args.erase === false ? [] : ['erase']),
          ext === '.bin' ? `loadbin "${firmware}", ${address}` : `loadfile "${firmware}"`,
          ...(args.reset === false ? [] : ['r']),
          ...(args.run === false ? [] : ['g']),
          'q',
        ].join('\n') + '\n'
        const scriptPath = path.join(dir, 'flash.jlink')
        await writeFile(scriptPath, script, { mode: 0o600 })

        const argv = ['-NoGui', '1', '-ExitOnError', '1']
        if (serial !== undefined) argv.push('-SelectEmuBySN', serial)
        argv.push('-CommanderScript', scriptPath)

        const result = await runProcess(config.jlinkExe, argv, {
          cwd: dir,
          timeoutMs: 60000,
          signal: exec.signal,
        })
        const output = tail(`${result.out}\n${result.err}`.trim())
        const ok = commandOkay(result)
        return {
          ok,
          summary: ok
            ? `Flashed ${path.basename(firmware)} to ${device}${serial === undefined ? '' : ` (SN ${serial})`}.`
            : `JLinkExe failed with exit code ${result.code}${result.timedOut ? ' (timeout)' : ''}${result.aborted ? ' (aborted)' : ''}.`,
          output,
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

function isPortOpen(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function waitForPort(port, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const attempt = () => {
      if (signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolve()
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() - started >= timeoutMs) reject(new Error('RTT port did not open'))
        else setTimeout(attempt, 150)
      })
    }
    attempt()
  })
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('could not allocate a free TCP port'))
      })
    })
  })
}

function captureRtt(port, durationMs, signal) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let data = ''
    let settled = false
    let timer
    let onAbort
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve({ data, error })
    }
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      timer = setTimeout(() => finish(undefined), durationMs)
    })
    socket.on('data', (chunk) => { data += chunk })
    socket.once('error', (error) => finish(String(error?.message ?? error)))
    socket.once('close', () => finish(undefined))
    onAbort = () => finish('aborted')
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function stopProcess(child) {
  if (child === undefined || child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 300))
  if (child.exitCode === null) child.kill('SIGKILL')
}


function rttTool(ctx, config) {
  return {
    name: 'jlink_rtt',
    description:
      'Capture RTT output from a running target through a JLinkGDBServerCLExe RTT telnet port. Never resets or halts the target.',
    parameters: RTT_PARAMETERS,
    output: {
      schema: RTT_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.output === undefined ? value.summary : `${value.summary}\n${value.output}`,
      }],
    },
    async execute(args, exec) {
      const device = deviceOf(args, config)
      const serial = serialOf(args, config)
      const iface = interfaceOf(args, config)
      const speed = speedOf(args, config)
      const durationMs = Number(args.durationMs ?? 5000)
      if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 60000) {
        throw argError('durationMs must be an integer between 100 and 60000')
      }

      let port
      if (args.port !== undefined) {
        port = Number(args.port)
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw argError('port must be an integer between 1 and 65535')
        }
        if (await isPortOpen(port)) {
          throw argError(`RTT port ${port} is already in use; stop the other J-Link GDB server first`)
        }
      } else {
        port = await findFreePort()
      }

      const cwd = await cwdOf(ctx, exec)
      const dir = await mkdtemp(path.join(tmpdir(), 'dsh-jlink-rtt-'))
      const serverArgs = [
        '-device', device,
        '-if', iface,
        '-speed', String(speed),
        '-RTTTelnetPort', String(port),
        '-noreset',
        '-nohalt',
        '-silent',
      ]
      if (serial !== undefined) serverArgs.push('-select', `USB=${serial}`)

      const server = spawn(config.gdbServer, serverArgs, {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let serverOut = ''
      let serverErr = ''
      server.stdout.on('data', (chunk) => { serverOut += chunk.toString() })
      server.stderr.on('data', (chunk) => { serverErr += chunk.toString() })
      server.once('error', (error) => { serverErr += String(error?.message ?? error) })

      try {
        try {
          await waitForPort(port, 5000, exec.signal)
        } catch (error) {
          return {
            ok: false,
            summary: `J-Link GDB server did not open RTT port ${port}.`,
            output: tail(`${serverOut}\n${serverErr}\n${String(error?.message ?? error)}`.trim()),
          }
        }
        if (server.exitCode !== null) {
          return {
            ok: false,
            summary: `J-Link GDB server exited with code ${server.exitCode}.`,
            output: tail(`${serverOut}\n${serverErr}`.trim()),
          }
        }

        const captured = await captureRtt(port, durationMs, exec.signal)
        const output = tail(captured.data.trim())
        const ok = output.length > 0 && captured.error === undefined
        return {
          ok,
          summary: ok
            ? `Captured RTT from ${device} on port ${port} for ${durationMs} ms.`
            : `RTT capture on port ${port} produced no usable output (${durationMs} ms)${captured.error === undefined ? '' : `: ${captured.error}`}.`,
          output,
        }
      } finally {
        await stopProcess(server)
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const disposers = [
    ctx.tools.register(flashTool(ctx, settings)),
    ctx.tools.register(rttTool(ctx, settings)),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
