import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const inject = ['tools', 'workingDirectory']

const DEFAULTS = {
  // Owner-configured allowed device paths. The model may only pick one of these.
  device: undefined,
  allowedDevices: [],
  // Trusted executables: absolute path or bare command name resolved via Host PATH.
  esptool: 'esptool',
  python: 'python3',
  flock: 'flock',
  // Serial monitor defaults.
  baud: 115200,
  monitorMaxBytes: 65536,
  // Bounded accumulation cap for any child-process output.
  maxOutputBytes: 65536,
  // Optional --chip override (e.g. 'esp32p4'); unset for auto-detect.
  chip: undefined,
  // Directory for cross-process lock files (must be absolute); default is /tmp.
  lockDir: undefined,
}

// flock exits with this code when the lock is held elsewhere (via -E).
const FLOCK_BUSY = 66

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

// ---- bounded output accumulation ----

class BoundedBuffer {
  constructor(max) {
    this.max = max
    this.parts = []
    this.size = 0
  }

  push(str) {
    if (this.max <= 0) return
    this.parts.push(str)
    this.size += str.length
    while (this.size > this.max && this.parts.length > 1) {
      const dropped = this.parts.shift()
      this.size -= dropped.length
    }
    if (this.parts.length === 1 && this.size > this.max) {
      this.parts[0] = this.parts[0].slice(-this.max)
      this.size = this.parts[0].length
    }
  }

  str() {
    return this.parts.join('')
  }
}

// ---- redaction (esptool diagnostic output only; serial logs are NOT redacted) ----

const MAC_PATTERN = /\b[0-9a-fA-F]{2}(?:[:-][0-9a-fA-F]{2}){5}\b/g

export function redact(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !/\bMAC\b/i.test(line))
    .join('\n')
    .replace(MAC_PATTERN, '<redacted>')
}

// ---- device resolution (allowlist + canonical path + serial-TTY type) ----

const SERIAL_TTY_NAME = /^tty(?:USB|ACM|S|AMA)[0-9]+$/

export function isSerialTtyName(name) {
  return SERIAL_TTY_NAME.test(name)
}

function configuredDevices(config) {
  const list = []
  if (config.device !== undefined && String(config.device) !== '') list.push(String(config.device))
  for (const item of Array.isArray(config.allowedDevices) ? config.allowedDevices : []) {
    if (item !== undefined && String(item) !== '') list.push(String(item))
  }
  return [...new Set(list)]
}

async function realDevicePath(device, deps) {
  if (typeof device !== 'string' || device === '') throw argError('device is empty')
  if (/[\r\n]/.test(device)) throw argError('device path must not contain newlines')
  if (!device.startsWith('/dev/')) throw argError('device must be an absolute path under /dev')
  let real
  try {
    real = await deps.realpath(device)
  } catch {
    throw argError(`device not found or disconnected: ${device}`)
  }
  if (!real.startsWith('/dev/')) throw argError(`device resolves outside /dev: ${real}`)
  let info
  try {
    info = await deps.stat(real)
  } catch {
    throw argError(`device cannot be stat'ed: ${device}`)
  }
  if (!info.isCharacterDevice()) throw argError(`device is not a character device: ${device}`)
  if (!isSerialTtyName(path.basename(real))) {
    throw argError(`device is not a serial TTY: ${device} (${real})`)
  }
  return real
}

export async function resolveDevice(args, config, deps = {}) {
  const realpathFn = deps.realpath ?? realpath
  const statFn = deps.stat ?? stat
  const io = { realpath: realpathFn, stat: statFn }

  const allowed = configuredDevices(config)
  if (allowed.length === 0) {
    throw argError('no device configured: the owner must set config.device or config.allowedDevices')
  }
  const chosen = args.device !== undefined ? String(args.device) : String(config.device ?? '')
  if (chosen === '' || chosen === 'undefined') {
    throw argError('device not configured: the owner must set config.device')
  }
  const real = await realDevicePath(chosen, io)
  const allowedReal = []
  for (const candidate of allowed) {
    try {
      allowedReal.push(await realpathFn(candidate))
    } catch {
      allowedReal.push(candidate)
    }
  }
  if (!allowedReal.includes(real)) {
    throw argError(`device is not in the owner-configured allowlist: ${chosen}`)
  }
  return real
}

// ---- cross-process lock (flock, kernel-released, no stale state) ----

export function lockPathFor(real, lockDir) {
  const key = createHash('sha256').update(real).digest('hex').slice(0, 24)
  return path.join(lockDir, `dsh-esp32-${key}.lock`)
}

export function flockWrapArgv(lockfile, commandArgv) {
  return ['-F', '-n', '-x', '-E', String(FLOCK_BUSY), lockfile, ...commandArgv]
}

function busyResult(device) {
  return {
    ok: false,
    summary: `device is busy: ${device} is held by another operation; retry after it finishes.`,
    output: '',
  }
}

// ---- trusted executables, sanitized env, controlled cwd ----

function trustedExecutableName(value, name) {
  const s = String(value ?? '').trim()
  if (s === '') throw argError(`${name} is not configured`)
  if (/[\r\n]/.test(s)) throw argError(`${name} must not contain newlines`)
  if (s.includes('/')) {
    if (!path.isAbsolute(s)) throw argError(`${name} must be an absolute path or a bare command name`)
  } else if (/[^\w.-]/.test(s)) {
    throw argError(`${name} has invalid characters`)
  }
  return s
}

export async function resolveExecutable(value, name) {
  const s = trustedExecutableName(value, name)
  if (path.isAbsolute(s)) {
    let info
    try {
      info = await stat(s)
    } catch {
      throw argError(`${name} not found: ${s}`)
    }
    if (!info.isFile()) throw argError(`${name} is not a file: ${s}`)
    if ((info.mode & 0o111) === 0) throw argError(`${name} is not executable: ${s}`)
  }
  return s
}

let cachedEnv

function sanitizedEnv() {
  if (cachedEnv === undefined) {
    cachedEnv = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? tmpdir(),
      LANG: process.env.LANG ?? 'C.UTF-8',
      TMPDIR: tmpdir(),
    }
  }
  return cachedEnv
}

async function runInTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-esp32-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function lockDirOf(config) {
  const dir = config.lockDir === undefined || config.lockDir === '' ? tmpdir() : String(config.lockDir)
  if (!path.isAbsolute(dir)) throw argError('config.lockDir must be an absolute directory')
  return dir
}

async function lockfileFor(device, lockDir) {
  await mkdir(lockDir, { recursive: true })
  return lockPathFor(device, lockDir)
}

// ---- process runner (argv only, no shell, bounded output, waits for close) ----

export function runProcess(file, args, { cwd, env, timeoutMs = 60000, signal, maxOutputBytes = 65536 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, out: '', err: String(error?.message ?? error), started: false, pid: null })
      return
    }

    const outBuf = new BoundedBuffer(maxOutputBytes)
    const errBuf = new BoundedBuffer(maxOutputBytes)
    let childStarted = false
    let stopReason
    let stopRequested = false
    let settled = false
    let timer

    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        code: child.exitCode ?? -1,
        out: outBuf.str(),
        err: errBuf.str(),
        started: childStarted,
        pid: child.pid ?? null,
        timedOut: stopReason === 'timeout',
        aborted: stopReason === 'abort',
      })
    }
    const requestStop = (reason) => {
      if (stopRequested) return
      stopRequested = true
      stopReason = reason
      if (child.exitCode === null) child.kill('SIGKILL')
      // Do not resolve here: wait for the 'close' event so the process has
      // actually exited before the caller proceeds.
    }
    const onAbort = () => requestStop('abort')

    child.stdout.on('data', (chunk) => outBuf.push(chunk.toString()))
    child.stderr.on('data', (chunk) => errBuf.push(chunk.toString()))
    child.once('spawn', () => { childStarted = true })
    child.once('error', (error) => {
      outBuf.push(String(error?.message ?? error))
      finish()
    })
    child.once('close', () => finish())

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => requestStop('timeout'), timeoutMs)
  })
}

// ---- esptool (v5 dashed subcommands, flock-wrapped) ----

function esptoolSubcommand(subArgs, config) {
  const argv = []
  if (config.chip !== undefined && String(config.chip) !== '') {
    const chip = String(config.chip)
    if (!/^[A-Za-z0-9_.-]+$/.test(chip)) {
      throw argError('config.chip must contain only letters, digits, dot, dash or underscore')
    }
    argv.push('--chip', chip)
  }
  argv.push(...subArgs)
  return argv
}

async function runEsptool(config, device, subArgs, { timeoutMs = 30000, signal, cwd } = {}) {
  const executable = await resolveExecutable(config.esptool, 'esptool')
  const flock = await resolveExecutable(config.flock, 'flock')
  const argv = ['--port', device, ...esptoolSubcommand(subArgs, config)]
  const lockfile = await lockfileFor(device, lockDirOf(config))
  return runProcess(flock, flockWrapArgv(lockfile, [executable, ...argv]), {
    cwd,
    env: sanitizedEnv(),
    timeoutMs,
    signal,
    maxOutputBytes: outputByteLimit(config),
  })
}

function summarize(result, okText, failText) {
  const output = tail(redact(`${result.out}\n${result.err}`.trim()))
  const ok = result.started === true && result.code === 0 && !result.timedOut && !result.aborted
  return {
    ok,
    summary: ok
      ? okText
      : `${failText}${result.timedOut ? ' (timeout)' : ''}${result.aborted ? ' (aborted)' : ''} (exit ${result.code}).`,
    output,
  }
}

export async function runChipInfo(config, device, { signal, cwd } = {}) {
  const id = await runEsptool(config, device, ['chip-id'], { timeoutMs: 30000, signal, cwd })
  if (id.code === FLOCK_BUSY) return busyResult(device)
  const flash = await runEsptool(config, device, ['flash-id'], { timeoutMs: 30000, signal, cwd })
  if (flash.code === FLOCK_BUSY) return busyResult(device)
  const idOk = id.started === true && id.code === 0 && !id.timedOut && !id.aborted
  const flashOk = flash.started === true && flash.code === 0 && !flash.timedOut && !flash.aborted
  return {
    ok: idOk && flashOk,
    summary: idOk && flashOk
      ? `Read chip and flash identity from ${device} (MAC redacted).`
      : 'esptool chip-id/flash-id failed.',
    output: tail(redact(`${id.out}\n${id.err}\n${flash.out}\n${flash.err}`.trim())),
  }
}

// ---- serial monitor (isolated Python helper, flock-wrapped) ----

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

function byteLimit(value, name, fallback) {
  const n = Number(value ?? fallback)
  if (!Number.isInteger(n) || n < 256 || n > 10485760) {
    throw argError(`config.${name} must be an integer between 256 and 10485760`)
  }
  return n
}

function monitorByteLimit(config) {
  return byteLimit(config.monitorMaxBytes, 'monitorMaxBytes', 65536)
}

function outputByteLimit(config) {
  return byteLimit(config.maxOutputBytes, 'maxOutputBytes', 65536)
}

export async function runMonitor(config, device, durationMs, baud, { signal, cwd } = {}) {
  const maxBytes = monitorByteLimit(config)
  const executable = await resolveExecutable(config.python, 'python')
  const flock = await resolveExecutable(config.flock, 'flock')
  // `-I` isolates the interpreter from PYTHONPATH / user site and environment.
  const argv = ['-I', '-c', MONITOR_SCRIPT, device, String(baud), String(durationMs), String(maxBytes)]
  const lockfile = await lockfileFor(device, lockDirOf(config))
  const result = await runProcess(flock, flockWrapArgv(lockfile, [executable, ...argv]), {
    cwd,
    env: sanitizedEnv(),
    timeoutMs: durationMs + 5000,
    signal,
    maxOutputBytes: outputByteLimit(config),
  })
  if (result.code === FLOCK_BUSY) return busyResult(device)
  const output = tail(`${result.out}\n${result.err}`.trim())
  const ok = result.started === true && result.code === 0 && !result.timedOut && !result.aborted
  return {
    ok,
    summary: ok
      ? `Captured serial output from ${device} for ${durationMs} ms at ${baud} baud.`
      : `Serial monitor on ${device} failed (exit ${result.code})${result.timedOut ? ' (timeout)' : ''}${result.aborted ? ' (aborted)' : ''}.`,
    output,
  }
}

// ---- argument validation ----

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

async function cwdOf(ctx, exec) {
  if (exec.agent !== undefined) {
    return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  }
  return process.cwd()
}

// ---- flash-manifest groundwork (E1.02, NOT wired to any tool) ----
//
// Flashing is unconditionally blocked on this stage. The manifest verifier is
// retained only as groundwork for the E1.02 authorization design; no tool
// registers it and no write path exists.

function offsetOf(value) {
  const s = String(value ?? '').trim()
  if (/^0x[0-9a-fA-F]+$/.test(s)) return s
  if (/^\d+$/.test(s)) return s
  throw argError('offset must be a decimal or 0x-prefixed integer')
}

export { offsetOf }

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function canonicalArtifactRoots(roots) {
  const result = []
  for (const root of Array.isArray(roots) ? roots : []) {
    const s = String(root ?? '').trim()
    if (s === '') continue
    if (!path.isAbsolute(s)) throw argError(`artifactRoots entries must be absolute: ${s}`)
    let real
    try {
      real = await realpath(s)
    } catch {
      throw argError(`artifact root not found: ${s}`)
    }
    const info = await stat(real)
    if (!info.isDirectory()) throw argError(`artifact root is not a directory: ${s}`)
    result.push(real)
  }
  return result
}

function underRoot(file, roots) {
  return roots.some((root) => file === root || file.startsWith(root + path.sep))
}

export async function loadManifest(manifestPath, artifactRoots) {
  const roots = await canonicalArtifactRoots(artifactRoots)
  if (roots.length === 0) throw argError('no artifact roots configured')

  const abs = path.resolve(manifestPath)
  let real
  try {
    real = await realpath(abs)
  } catch {
    throw argError(`manifest not found: ${manifestPath}`)
  }
  if (!underRoot(real, roots)) {
    throw argError(`manifest is not inside an artifact root: ${manifestPath}`)
  }
  const info = await stat(real)
  if (!info.isFile()) throw argError(`manifest is not a regular file: ${manifestPath}`)

  let parsed
  try {
    parsed = JSON.parse(await readFile(real, 'utf8'))
  } catch (error) {
    throw argError(`manifest is not valid JSON: ${error?.message ?? error}`)
  }
  const segments = parsed?.segments
  if (!Array.isArray(segments) || segments.length === 0) {
    throw argError('manifest must declare a non-empty "segments" array')
  }

  const manifestDir = path.dirname(real)
  const resolved = []
  for (const [index, segment] of segments.entries()) {
    if (typeof segment?.file !== 'string' || segment.file === '') {
      throw argError(`manifest segment ${index}: "file" is required`)
    }
    if (typeof segment?.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(segment.sha256)) {
      throw argError(`manifest segment ${index}: "sha256" must be a 64-hex string`)
    }
    if (!Number.isInteger(segment?.size) || segment.size < 0) {
      throw argError(`manifest segment ${index}: "size" must be a non-negative integer`)
    }
    const offset = offsetOf(segment.offset)

    const fileAbs = path.resolve(manifestDir, segment.file)
    let fileReal
    try {
      fileReal = await realpath(fileAbs)
    } catch {
      throw argError(`manifest segment ${index}: file not found: ${segment.file}`)
    }
    if (!underRoot(fileReal, roots)) {
      throw argError(`manifest segment ${index}: file is outside the artifact roots: ${segment.file}`)
    }
    const fileStat = await stat(fileReal)
    if (!fileStat.isFile()) throw argError(`manifest segment ${index}: not a regular file: ${segment.file}`)
    if (fileStat.size !== segment.size) {
      throw argError(`manifest segment ${index}: size mismatch for ${segment.file} (manifest ${segment.size}, actual ${fileStat.size})`)
    }
    const digest = await sha256File(fileReal)
    if (digest.toLowerCase() !== segment.sha256.toLowerCase()) {
      throw argError(`manifest segment ${index}: sha256 mismatch for ${segment.file}`)
    }
    resolved.push({ offset, file: fileReal })
  }
  return { segments: resolved }
}

// ---- tool factories (chip-info + monitor only) ----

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
      'Read chip and flash identity from an owner-configured ESP32 serial device via esptool. No flash or eFuse write; the MAC address is always redacted. Note: identifying the chip resets the MCU into the bootloader stub, so this is not read-only with respect to the running application.',
    parameters: { type: 'object', additionalProperties: false, properties: { device: DEVICE_PARAMETER } },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      const device = await resolveDevice(args, config)
      const cwd = await cwdOf(ctx, exec)
      return runInTempDir((dir) => runChipInfo(config, device, { signal: exec.signal, cwd: dir }))
    },
  }
}

export function monitorTool(ctx, config) {
  return {
    name: 'esp32_monitor',
    description:
      'Capture serial console output from an owner-configured ESP32 device for a bounded time window. Opens the port exclusively and never writes to the device. Output is tail-capped and is NOT secret-redacted.',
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
      return runInTempDir((dir) => runMonitor(config, device, durationMs, baud, { signal: exec.signal, cwd: dir }))
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const disposers = [
    ctx.tools.register(chipInfoTool(ctx, settings)),
    ctx.tools.register(monitorTool(ctx, settings)),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
