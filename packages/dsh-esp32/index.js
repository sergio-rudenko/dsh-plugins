import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export const inject = ['tools', 'workingDirectory']

const DEFAULTS = {
  // Owner-configured allowed device paths. The model may only pick one of these.
  device: undefined,
  allowedDevices: [],
  // Executables; absolute paths when the Host process PATH does not include them.
  esptool: 'esptool',
  python: 'python3',
  // Serial monitor defaults.
  baud: 115200,
  monitorMaxBytes: 65536,
  // Flash is disabled until the owner flips this to true.
  allowFlash: false,
  // Optional --chip override (e.g. 'esp32p4'); leave unset to let esptool auto-detect.
  chip: undefined,
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    output: { type: 'string' },
  },
  required: ['ok', 'summary'],
}

const DEVICE_PARAMETER = {
  type: 'string',
  description:
    'Serial device to use. Must be one of the owner-configured devices; omit to use the bundle config default.',
}

function argError(message) {
  const error = new Error(message)
  error.name = 'ToolArgsError'
  return error
}

function tail(text, max = 6000) {
  const value = text ?? ''
  return value.length <= max ? value : value.slice(-max)
}

// ---- device resolution (allowlist + real path + character-device check) ----

function configuredDevices(config) {
  const list = []
  if (config.device !== undefined && String(config.device) !== '') list.push(String(config.device))
  for (const item of Array.isArray(config.allowedDevices) ? config.allowedDevices : []) {
    if (item !== undefined && String(item) !== '') list.push(String(item))
  }
  return [...new Set(list)]
}

async function realDevicePath(device) {
  if (typeof device !== 'string' || device === '') throw argError('device is empty')
  if (/[\r\n]/.test(device)) throw argError('device path must not contain newlines')
  if (!device.startsWith('/dev/')) throw argError('device must be an absolute path under /dev')
  let real
  try {
    real = await realpath(device)
  } catch {
    throw argError(`device not found: ${device}`)
  }
  let info
  try {
    info = await stat(real)
  } catch {
    throw argError(`device cannot be stat'ed: ${device}`)
  }
  if (!info.isCharacterDevice()) {
    throw argError(`device is not a character device: ${device}`)
  }
  return real
}

export async function resolveDevice(args, config) {
  const allowed = configuredDevices(config)
  if (allowed.length === 0) {
    throw argError('no device configured: the owner must set config.device or config.allowedDevices')
  }
  const chosen = args.device !== undefined ? String(args.device) : String(config.device ?? '')
  if (chosen === '' || chosen === 'undefined') {
    throw argError('device not configured: the owner must set config.device')
  }
  const real = await realDevicePath(chosen)
  const allowedReal = []
  for (const candidate of allowed) {
    try {
      allowedReal.push(await realpath(candidate))
    } catch {
      // keep the raw candidate so the error below stays deterministic
      allowedReal.push(candidate)
    }
  }
  if (!allowedReal.includes(real)) {
    throw argError(`device is not in the owner-configured allowlist: ${chosen}`)
  }
  return real
}

// ---- in-process device lock (shared across every session of this Host) ----

const deviceLocks = new Map()

export function acquireDeviceLock(real, label) {
  if (deviceLocks.has(real)) {
    return { ok: false, holder: deviceLocks.get(real) }
  }
  deviceLocks.set(real, { label, since: Date.now() })
  return { ok: true }
}

export function releaseDeviceLock(real) {
  deviceLocks.delete(real)
}

export async function withDeviceLock(real, label, fn) {
  const acquired = acquireDeviceLock(real, label)
  if (!acquired.ok) {
    throw argError(
      `device is busy: ${real} is held by another ESP32 operation (${acquired.holder.label}); retry after it finishes`,
    )
  }
  try {
    return await fn()
  } finally {
    releaseDeviceLock(real)
  }
}

// ---- process runner (argv only, no shell) ----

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

function runEsptool(config, device, subArgs, { timeoutMs = 30000, signal, cwd } = {}) {
  const argv = ['--port', device]
  if (config.chip !== undefined && String(config.chip) !== '') {
    const chip = String(config.chip)
    if (!/^[A-Za-z0-9_.-]+$/.test(chip)) throw argError('config.chip must contain only letters, digits, dot, dash or underscore')
    argv.push('--chip', chip)
  }
  argv.push(...subArgs)
  return runProcess(config.esptool, argv, { cwd, timeoutMs, signal })
}

// ---- MAC redaction ----

export function stripMac(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !/\bMAC\b/i.test(line))
    .join('\n')
}

function summarize(result, ok, okText, failText) {
  const output = tail(`${result.out}\n${result.err}`.trim())
  const okNow = ok ?? (result.code === 0 && !result.timedOut && !result.aborted)
  return {
    ok: okNow,
    summary: okNow
      ? okText
      : `${failText}${result.timedOut ? ' (timeout)' : ''}${result.aborted ? ' (aborted)' : ''} (exit ${result.code}).`,
    output,
  }
}

// ---- typed operations ----

export async function runChipInfo(config, device, { signal, cwd } = {}) {
  const id = await runEsptool(config, device, ['chip_id'], { timeoutMs: 30000, signal, cwd })
  const safe = stripMac(`${id.out}\n${id.err}`.trim())
  const flash = await runEsptool(config, device, ['flash_id'], { timeoutMs: 30000, signal, cwd })
  const idOk = id.code === 0 && !id.timedOut && !id.aborted
  const flashOk = flash.code === 0 && !flash.timedOut && !flash.aborted
  const output = tail(`${safe}\n${flash.out}\n${flash.err}`.trim())
  return {
    ok: idOk && flashOk,
    summary: idOk && flashOk
      ? `Read chip and flash info from ${device} (MAC redacted).`
      : 'esptool chip_id/flash_id failed.',
    output,
  }
}

export async function runReset(config, device, { signal, cwd } = {}) {
  // `run` re-enters the application: non-destructive, does not write flash or eFuse.
  const result = await runEsptool(config, device, ['run'], { timeoutMs: 30000, signal, cwd })
  return summarize(result, undefined, `Reset ${device} into the running application.`, 'esptool run failed')
}

export async function runFlash(config, device, firmware, offset, verify, { signal, cwd } = {}) {
  const subArgs = []
  if (verify === true) subArgs.push('--verify')
  subArgs.push('write_flash', offset, firmware)
  const result = await runEsptool(config, device, subArgs, { timeoutMs: 300000, signal, cwd })
  return summarize(
    result,
    undefined,
    `Flashed ${path.basename(firmware)} at ${offset} on ${device}.`,
    'esptool write_flash failed',
  )
}

// ---- serial monitor (fixed Python helper, parameters via argv only) ----

export const MONITOR_SCRIPT = [
  "import sys, time",
  "import serial",
  "dev, baud_s, dur_s, max_s = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
  "baud = int(baud_s)",
  "dur = float(dur_s) / 1000.0",
  "maxb = int(max_s)",
  "try:",
  "    ser = serial.Serial(dev, baud, timeout=0.1, exclusive=True)",
  "except Exception as exc:",
  "    print('serial open failed: %s' % exc, file=sys.stderr)",
  "    sys.exit(2)",
  "try:",
  "    end = time.time() + dur",
  "    buf = bytearray()",
  "    while time.time() < end:",
  "        chunk = ser.read(4096)",
  "        if chunk:",
  "            buf.extend(chunk)",
  "            if len(buf) > maxb:",
  "                buf = buf[-maxb:]",
  "        else:",
  "            time.sleep(0.02)",
  "finally:",
  "    ser.close()",
  "sys.stdout.buffer.write(bytes(buf))",
].join('\n')

export async function runMonitor(config, device, durationMs, baud, { signal, cwd } = {}) {
  const maxBytes = Number(config.monitorMaxBytes ?? 65536)
  const argv = ['-c', MONITOR_SCRIPT, device, String(baud), String(durationMs), String(maxBytes)]
  const result = await runProcess(config.python, argv, { cwd, timeoutMs: durationMs + 5000, signal })
  const output = tail(`${result.out}\n${result.err}`.trim())
  const ok = result.code === 0 && !result.timedOut && !result.aborted
  return {
    ok,
    summary: ok
      ? `Captured serial output from ${device} for ${durationMs} ms at ${baud} baud.`
      : `Serial monitor on ${device} failed (exit ${result.code})${result.timedOut ? ' (timeout)' : ''}${result.aborted ? ' (aborted)' : ''}.`,
    output,
  }
}

// ---- argument validation helpers ----

function durationOf(args) {
  const value = Number(args.durationMs ?? 5000)
  if (!Number.isInteger(value) || value < 100 || value > 60000) {
    throw argError('durationMs must be an integer between 100 and 60000')
  }
  return value
}

function baudOf(args, config) {
  const value = Number(args.baud ?? config.baud ?? 115200)
  if (!Number.isInteger(value) || value < 300 || value > 4000000) {
    throw argError('baud must be an integer between 300 and 4000000')
  }
  return value
}

export function offsetOf(value) {
  const s = String(value ?? '').trim()
  if (/^0x[0-9a-fA-F]+$/.test(s)) return s
  if (/^\d+$/.test(s)) return s
  throw argError('offset must be a decimal or 0x-prefixed integer')
}

export async function firmwareOf(cwd, firmware) {
  if (typeof firmware !== 'string' || firmware.trim() === '') throw argError('firmware is required')
  if (/[\r\n"]/.test(firmware)) throw argError('firmware path must not contain newlines or double quotes')
  const abs = path.resolve(cwd, firmware)
  const ext = path.extname(abs).toLowerCase()
  if (!['.bin', '.hex'].includes(ext)) throw argError('firmware must end with .bin or .hex')
  try {
    const info = await stat(abs)
    if (!info.isFile()) throw new Error('not a regular file')
  } catch {
    throw argError(`firmware not found or not a regular file: ${abs}`)
  }
  return abs
}

async function cwdOf(ctx, exec) {
  if (exec.agent !== undefined) {
    return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  }
  return process.cwd()
}

// ---- tool factories ----

function renderOutput(_args, value) {
  return [{
    type: 'text',
    text: value.output === undefined || value.output === '' ? value.summary : `${value.summary}\n${value.output}`,
  }]
}

export function chipInfoTool(ctx, config) {
  return {
    name: 'esp32_chip_info',
    description:
      'Read chip and flash identity from an owner-configured ESP32 serial device via esptool. Read-only: no flash or eFuse write. The MAC address is always redacted from the output.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        device: DEVICE_PARAMETER,
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      const device = await resolveDevice(args, config)
      const cwd = await cwdOf(ctx, exec)
      return withDeviceLock(device, 'chip-info', () => runChipInfo(config, device, { signal: exec.signal, cwd }))
    },
  }
}

export function monitorTool(ctx, config) {
  return {
    name: 'esp32_monitor',
    description:
      'Capture serial console output from an owner-configured ESP32 device for a bounded time window. Opens the port exclusively and never writes to the device.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        device: DEVICE_PARAMETER,
        baud: { type: 'integer', description: 'Baud rate for the serial console (default 115200).' },
        durationMs: { type: 'integer', description: 'Capture window in ms (default 5000, max 60000).' },
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      const device = await resolveDevice(args, config)
      const durationMs = durationOf(args)
      const baud = baudOf(args, config)
      const cwd = await cwdOf(ctx, exec)
      return withDeviceLock(device, 'monitor', () =>
        runMonitor(config, device, durationMs, baud, { signal: exec.signal, cwd }))
    },
  }
}

export function resetTool(ctx, config) {
  return {
    name: 'esp32_reset',
    description:
      'Reset an owner-configured ESP32 device into its running application via esptool. Non-destructive: no flash or eFuse write.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        device: DEVICE_PARAMETER,
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      const device = await resolveDevice(args, config)
      const cwd = await cwdOf(ctx, exec)
      return withDeviceLock(device, 'reset', () => runReset(config, device, { signal: exec.signal, cwd }))
    },
  }
}

export function flashTool(ctx, config) {
  return {
    name: 'esp32_flash',
    description:
      'Flash one verified .bin or .hex artifact at an explicit offset onto an owner-configured ESP32 device. Disabled until the owner sets config.allowFlash=true; never erases all flash and never writes eFuse.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        firmware: { type: 'string', description: 'Firmware path relative to the session cwd, or absolute (.bin or .hex).' },
        offset: { type: 'string', description: 'Flash offset, decimal or 0x-prefixed (e.g. 0x10000).' },
        device: DEVICE_PARAMETER,
        verify: { type: 'boolean', description: 'Verify after writing (default false).' },
      },
      required: ['firmware', 'offset'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      if (config.allowFlash !== true) {
        return {
          ok: false,
          summary: 'flash is disabled by configuration; the owner must set config.allowFlash=true before this operation is authorized.',
          output: '',
        }
      }
      const device = await resolveDevice(args, config)
      const offset = offsetOf(args.offset)
      const cwd = await cwdOf(ctx, exec)
      const firmware = await firmwareOf(cwd, args.firmware)
      return withDeviceLock(device, 'flash', () =>
        runFlash(config, device, firmware, offset, args.verify === true, { signal: exec.signal, cwd }))
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const disposers = [
    ctx.tools.register(chipInfoTool(ctx, settings)),
    ctx.tools.register(monitorTool(ctx, settings)),
    ctx.tools.register(resetTool(ctx, settings)),
    ctx.tools.register(flashTool(ctx, settings)),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
