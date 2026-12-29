import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const inject = ['tools', 'workingDirectory']

const DEFAULTS = {
  // Owner-configured allowed device paths. The model may only pick one of these.
  device: undefined,
  allowedDevices: [],
  // Executables: absolute path or bare command name resolved via the Host PATH.
  esptool: 'esptool',
  python: 'python3',
  // Serial monitor defaults.
  baud: 115200,
  monitorMaxBytes: 65536,
  // Bounded accumulation cap for any child-process output.
  maxOutputBytes: 65536,
  // Flash is disabled until the owner flips this to true.
  allowFlash: false,
  // Canonical directories that may contain the owner-authored flash manifest
  // and the artifacts it references. Must be owner-controlled (outside the
  // agent workspace).
  artifactRoots: [],
  // Optional --chip override (e.g. 'esp32p4'); unset for auto-detect.
  chip: undefined,
  // Directory for cross-process lock files; default is the system temp dir.
  lockDir: undefined,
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

// ---- device resolution (allowlist + real path + serial-TTY type) ----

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

async function realDevicePath(device) {
  if (typeof device !== 'string' || device === '') throw argError('device is empty')
  if (/[\r\n]/.test(device)) throw argError('device path must not contain newlines')
  if (!device.startsWith('/dev/')) throw argError('device must be an absolute path under /dev')
  let real
  try {
    real = await realpath(device)
  } catch {
    throw argError(`device not found or disconnected: ${device}`)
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
  if (!isSerialTtyName(path.basename(real))) {
    throw argError(`device is not a serial TTY: ${device} (${real})`)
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
      allowedReal.push(candidate)
    }
  }
  if (!allowedReal.includes(real)) {
    throw argError(`device is not in the owner-configured allowlist: ${chosen}`)
  }
  return real
}

// ---- cross-process device lock (OS level, keyed by canonical device path) ----

function lockPathFor(real, lockDir) {
  const key = createHash('sha256').update(real).digest('hex').slice(0, 24)
  return path.join(lockDir, `dsh-esp32-${key}.lock`)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function readLockOwner(lockPath) {
  try {
    return JSON.parse(await readFile(lockPath, 'utf8'))
  } catch {
    return undefined
  }
}

export async function acquireDeviceLock(real, label, lockDir = tmpdir()) {
  const lockPath = lockPathFor(real, lockDir)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle
    try {
      handle = await open(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const owner = await readLockOwner(lockPath)
      if (owner && owner.pid !== process.pid && !isAlive(owner.pid)) {
        await rm(lockPath, { force: true })
        continue
      }
      return { ok: false, holder: owner?.label ?? 'unknown' }
    }
    await handle.writeFile(JSON.stringify({ pid: process.pid, label, since: Date.now() }))
    return {
      ok: true,
      lockPath,
      release: async () => {
        await handle.close()
        await rm(lockPath, { force: true })
      },
    }
  }
  const owner = await readLockOwner(lockPathFor(real, lockDir))
  return { ok: false, holder: owner?.label ?? 'unknown' }
}

export async function withDeviceLock(real, label, lockDir, fn) {
  const lock = await acquireDeviceLock(real, label, lockDir)
  if (!lock.ok) {
    throw argError(`device is busy: ${real} is held by another operation (${lock.holder}); retry after it finishes`)
  }
  try {
    return await fn()
  } finally {
    await lock.release()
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
      // actually exited before any device lock is released.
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

// ---- esptool (v5 dashed subcommands) ----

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
  const argv = ['--port', device, ...esptoolSubcommand(subArgs, config)]
  return runProcess(executable, argv, {
    cwd,
    env: sanitizedEnv(),
    timeoutMs,
    signal,
    maxOutputBytes: config.maxOutputBytes,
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
  const flash = await runEsptool(config, device, ['flash-id'], { timeoutMs: 30000, signal, cwd })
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

export async function runReset(config, device, { signal, cwd } = {}) {
  const result = await runEsptool(config, device, ['run'], { timeoutMs: 30000, signal, cwd })
  return summarize(result, `Reset ${device} into the running application.`, 'esptool run failed')
}

// ---- flash manifest (owner-authored, verifiable segment list) ----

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
  if (roots.length === 0) throw argError('no artifact roots configured: the owner must set config.artifactRoots')

  const abs = path.resolve(manifestPath)
  let real
  try {
    real = await realpath(abs)
  } catch {
    throw argError(`manifest not found: ${manifestPath}`)
  }
  if (!underRoot(real, roots)) {
    throw argError(`manifest is not inside an owner-configured artifact root: ${manifestPath}`)
  }
  let info
  try {
    info = await stat(real)
  } catch {
    throw argError(`manifest cannot be stat'ed: ${manifestPath}`)
  }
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

export async function runFlash(config, device, manifestPath, { signal, cwd } = {}) {
  const { segments } = await loadManifest(manifestPath, config.artifactRoots)
  const subArgs = ['write-flash']
  for (const segment of segments) subArgs.push(segment.offset, segment.file)
  const result = await runEsptool(config, device, subArgs, { timeoutMs: 300000, signal, cwd })
  return summarize(
    result,
    `Flashed ${segments.length} verified segment(s) onto ${device}.`,
    'esptool write-flash failed',
  )
}

// ---- serial monitor (fixed Python helper, isolated interpreter) ----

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

function monitorByteLimit(config) {
  const value = Number(config.monitorMaxBytes ?? 65536)
  if (!Number.isInteger(value) || value < 256 || value > 10485760) {
    throw argError('config.monitorMaxBytes must be an integer between 256 and 10485760')
  }
  return value
}

export async function runMonitor(config, device, durationMs, baud, { signal, cwd } = {}) {
  const maxBytes = monitorByteLimit(config)
  const executable = await resolveExecutable(config.python, 'python')
  // `-I` isolates the interpreter from PYTHONPATH / user site and environment.
  const argv = ['-I', '-c', MONITOR_SCRIPT, device, String(baud), String(durationMs), String(maxBytes)]
  const result = await runProcess(executable, argv, {
    cwd,
    env: sanitizedEnv(),
    timeoutMs: durationMs + 5000,
    signal,
    maxOutputBytes: config.maxOutputBytes,
  })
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

async function manifestPathOf(cwd, manifest) {
  if (typeof manifest !== 'string' || manifest.trim() === '') throw argError('manifest is required')
  if (/[\r\n"]/.test(manifest)) throw argError('manifest path must not contain newlines or double quotes')
  return path.resolve(cwd, manifest)
}

// ---- tool factories ----

function renderOutput(_args, value) {
  return [{
    type: 'text',
    text: value.output === undefined || value.output === '' ? value.summary : `${value.summary}\n${value.output}`,
  }]
}

function lockDirOf(config) {
  const dir = config.lockDir === undefined || config.lockDir === '' ? tmpdir() : String(config.lockDir)
  if (!path.isAbsolute(dir)) throw argError('config.lockDir must be an absolute directory')
  return dir
}

export function chipInfoTool(ctx, config) {
  return {
    name: 'esp32_chip_info',
    description:
      'Read chip and flash identity from an owner-configured ESP32 serial device via esptool. Read-only: no flash or eFuse write. The MAC address is always redacted.',
    parameters: { type: 'object', additionalProperties: false, properties: { device: DEVICE_PARAMETER } },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      const device = await resolveDevice(args, config)
      const lockDir = lockDirOf(config)
      const cwd = await cwdOf(ctx, exec)
      return runInTempDir((dir) =>
        withDeviceLock(device, 'chip-info', lockDir, () =>
          runChipInfo(config, device, { signal: exec.signal, cwd: dir })))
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
      const lockDir = lockDirOf(config)
      const cwd = await cwdOf(ctx, exec)
      return runInTempDir((dir) =>
        withDeviceLock(device, 'monitor', lockDir, () =>
          runMonitor(config, device, durationMs, baud, { signal: exec.signal, cwd: dir })))
    },
  }
}

export function resetTool(ctx, config) {
  return {
    name: 'esp32_reset',
    description:
      'Reset an owner-configured ESP32 device into its running application via esptool. Non-destructive: no flash or eFuse write.',
    parameters: { type: 'object', additionalProperties: false, properties: { device: DEVICE_PARAMETER } },
    output: { schema: OUTPUT_SCHEMA, render: renderOutput },
    async execute(args, exec) {
      const device = await resolveDevice(args, config)
      const lockDir = lockDirOf(config)
      const cwd = await cwdOf(ctx, exec)
      return runInTempDir((dir) =>
        withDeviceLock(device, 'reset', lockDir, () =>
          runReset(config, device, { signal: exec.signal, cwd: dir })))
    },
  }
}

export function flashTool(ctx, config) {
  return {
    name: 'esp32_flash',
    description:
      'Flash an owner-authored, verified manifest (segments with sha256/size/offset) onto an owner-configured ESP32 device. Disabled until the owner sets config.allowFlash=true and config.artifactRoots. Never erases all flash and never writes eFuse.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        manifest: { type: 'string', description: 'Path to the owner-authored flash manifest JSON (must be inside an artifact root).' },
        device: DEVICE_PARAMETER,
      },
      required: ['manifest'],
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
      const lockDir = lockDirOf(config)
      const cwd = await cwdOf(ctx, exec)
      const manifest = await manifestPathOf(cwd, args.manifest)
      return runInTempDir((dir) =>
        withDeviceLock(device, 'flash', lockDir, () =>
          runFlash(config, device, manifest, { signal: exec.signal, cwd: dir })))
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
