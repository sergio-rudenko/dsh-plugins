import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  redact,
  offsetOf,
  isSerialTtyName,
  resolveDevice,
  resolveExecutable,
  runProcess,
  runChipInfo,
  runMonitor,
  loadManifest,
  lockPathFor,
  flockWrapArgv,
  apply,
} from '../index.js'

const signal = () => new AbortController().signal

async function makeTemp() {
  return mkdtemp(path.join(tmpdir(), 'dsh-esp32-test-'))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

// ---- pure helpers ----

test('isSerialTtyName accepts serial TTY node names only', () => {
  for (const name of ['ttyUSB0', 'ttyUSB12', 'ttyACM0', 'ttyS0', 'ttyAMA0']) {
    assert.equal(isSerialTtyName(name), true, name)
  }
  for (const name of ['null', 'zero', 'random', 'pts', '3', 'tty', 'ttyUSB', 'ttyUSBx']) {
    assert.equal(isSerialTtyName(name), false, name)
  }
})

test('redact removes MAC lines and inline MAC patterns', () => {
  const input = [
    'Chip is ESP32-P4 (revision v1.3)',
    'MAC: aa:bb:cc:dd:ee:ff',
    'Base MAC: aa:bb:cc:dd:ee:ff',
    'Crystal is 40MHz',
    'some line with aa:bb:cc:dd:ee:ff inline',
  ].join('\n')
  const out = redact(input)
  assert.match(out, /ESP32-P4/)
  assert.match(out, /40MHz/)
  assert.doesNotMatch(out, /aa:bb:cc/)
  assert.doesNotMatch(out, /\bMAC\b/i)
})

test('offsetOf accepts decimal and 0x hex, rejects junk', () => {
  assert.equal(offsetOf('0x10000'), '0x10000')
  assert.equal(offsetOf('65536'), '65536')
  assert.throws(() => offsetOf('0xZZ'), /offset must be/)
  assert.throws(() => offsetOf(''), /offset must be/)
})

// ---- device resolution (hardware-independent via injected deps) ----

function fakeRealpath(map) {
  return async (p) => {
    if (!(p in map)) {
      const error = new Error(`ENOENT ${p}`)
      error.code = 'ENOENT'
      throw error
    }
    return map[p]
  }
}

const charDev = { isCharacterDevice: () => true, isFile: () => false, isDirectory: () => false }
const regularFile = { isCharacterDevice: () => false, isFile: () => true, isDirectory: () => false }

test('resolveDevice: explicit argument, alias, canonical /dev, serial-TTY, disconnect', async () => {
  const deps = {
    realpath: fakeRealpath({
      '/dev/ttyUSB0': '/dev/ttyUSB0',
      '/dev/serial/by-id/foo': '/dev/ttyUSB0',
      '/dev/null': '/dev/null',
      '/dev/evil': '/tmp/outside',
    }),
    stat: async () => charDev,
  }

  // The explicit argument is canonicalized; no bundle config is required.
  assert.equal(await resolveDevice({ device: '/dev/serial/by-id/foo' }, deps), '/dev/ttyUSB0')
  assert.equal(await resolveDevice({ device: '/dev/ttyUSB0' }, deps), '/dev/ttyUSB0')
  await assert.rejects(() => resolveDevice({}, deps), /device is required/)
  await assert.rejects(() => resolveDevice({ device: '' }, deps), /device is required/)
  // canonical path outside /dev
  await assert.rejects(
    () => resolveDevice({ device: '/dev/evil' }, deps),
    /resolves outside \/dev/,
  )
  // disconnected / missing
  await assert.rejects(
    () => resolveDevice({ device: '/dev/ttyUSB9' }, deps),
    /not found or disconnected/,
  )
  // non-serial char device
  await assert.rejects(
    () => resolveDevice({ device: '/dev/null' }, deps),
    /not a serial TTY/,
  )
  // not a character device
  await assert.rejects(
    () => resolveDevice({ device: '/dev/ttyUSB0' }, { ...deps, stat: async () => regularFile }),
    /not a character device/,
  )
  // not a /dev path at all
  await assert.rejects(
    () => resolveDevice({ device: '/etc/passwd' }, deps),
    /must be an absolute path under \/dev/,
  )
})

// ---- executable resolution ----

test('resolveExecutable accepts absolute paths and bare names only', async () => {
  const node = process.execPath
  assert.equal(await resolveExecutable(node, 'esptool'), node)
  assert.equal(await resolveExecutable('esptool', 'esptool'), 'esptool')
  await assert.rejects(() => resolveExecutable('./esptool', 'esptool'), /absolute path or a bare command/)
  await assert.rejects(() => resolveExecutable('../bin/esptool', 'esptool'), /absolute path or a bare command/)
  await assert.rejects(() => resolveExecutable('/no/such/esptool', 'esptool'), /not found/)
})

// ---- flock lock (cross-process, kernel-released, no stale state) ----

test('flock lock grants exactly one under 8-way contention', async () => {
  const dir = await makeTemp()
  const lockfile = lockPathFor('/dev/testkey', dir)
  const attempt = () => runProcess('flock', flockWrapArgv(lockfile, ['sleep', '0.4']), { cwd: dir, timeoutMs: 3000 })
  const results = await Promise.all(Array.from({ length: 8 }, attempt))
  const granted = results.filter((r) => r.code === 0).length
  const busy = results.filter((r) => r.code === 66).length
  assert.equal(granted, 1)
  assert.equal(busy, 7)
  // the lock file must persist (never removed)
  await assert.doesNotReject(() => readFile(lockfile))
  await rm(dir, { recursive: true, force: true })
})

test('different canonical devices can hold independent locks concurrently', async () => {
  const dir = await makeTemp()
  const first = lockPathFor('/dev/ttyUSB0', dir)
  const second = lockPathFor('/dev/ttyUSB1', dir)
  assert.notEqual(first, second)
  const results = await Promise.all([
    runProcess('flock', flockWrapArgv(first, ['sleep', '0.2']), { cwd: dir, timeoutMs: 2000 }),
    runProcess('flock', flockWrapArgv(second, ['sleep', '0.2']), { cwd: dir, timeoutMs: 2000 }),
  ])
  assert.deepEqual(results.map(({ code }) => code), [0, 0])
  await rm(dir, { recursive: true, force: true })
})

test('flock lock is released after timeout and abort', async () => {
  const dir = await makeTemp()
  const timeoutLock = lockPathFor('/dev/timeout-device', dir)
  const timedOut = await runProcess('flock', flockWrapArgv(timeoutLock, ['sleep', '5']), {
    cwd: dir,
    timeoutMs: 100,
  })
  assert.equal(timedOut.timedOut, true)
  assert.equal((await runProcess('flock', flockWrapArgv(timeoutLock, ['true']), { cwd: dir, timeoutMs: 2000 })).code, 0)

  const abortLock = lockPathFor('/dev/abort-device', dir)
  const controller = new AbortController()
  const abortedPromise = runProcess('flock', flockWrapArgv(abortLock, ['sleep', '5']), {
    cwd: dir,
    timeoutMs: 2000,
    signal: controller.signal,
  })
  await sleep(100)
  controller.abort()
  const aborted = await abortedPromise
  assert.equal(aborted.aborted, true)
  assert.equal((await runProcess('flock', flockWrapArgv(abortLock, ['true']), { cwd: dir, timeoutMs: 2000 })).code, 0)
  await rm(dir, { recursive: true, force: true })
})

test('flock lock is released when the holder process dies (no stale lock)', async () => {
  const dir = await makeTemp()
  const lockfile = lockPathFor('/dev/testkey2', dir)
  const holder = spawn('flock', ['-F', '-x', lockfile, 'sleep', '5'], { stdio: 'ignore' })
  await sleep(250)
  holder.kill('SIGKILL')
  await new Promise((resolve) => holder.once('close', resolve))
  const res = await runProcess('flock', flockWrapArgv(lockfile, ['true']), { cwd: dir, timeoutMs: 2000 })
  assert.equal(res.code, 0, 'lock must be re-acquirable after holder death')
  await rm(dir, { recursive: true, force: true })
})

// ---- strict mock esptool (rejects anything invalid in esptool v5 / any write) ----

async function makeFakeEsptool(dir) {
  const exe = path.join(dir, 'fake-esptool')
  const script = [
    '#!/bin/sh',
    'for a in "$@"; do',
    '  case "$a" in',
    '    --verify|erase-flash|erase_flash|--erase-all|chip_id|flash_id|write_flash|write-flash|run)',
    '      echo "UNSUPPORTED: $a" >&2; exit 9 ;;',
    '  esac',
    'done',
    'for a in "$@"; do',
    '  if [ "$a" = "chip-id" ]; then',
    "    printf 'Chip is ESP32-P4 (revision v1.3)\\nMAC: aa:bb:cc:dd:ee:ff\\nCrystal is 40MHz\\n'",
    '    exit 0',
    '  elif [ "$a" = "flash-id" ]; then',
    "    printf 'Manufacturer: c8\\nDevice: 4018\\nDetected flash size: 16MB\\n'",
    "    printf 'note: MAC aa:bb:cc:dd:ee:ff on stderr\\n' >&2",
    '    exit 0',
    '  fi',
    'done',
    "printf 'no recognized command\\n'; exit 1",
  ].join('\n')
  await writeFile(exe, script, { mode: 0o755 })
  return { exe }
}

test('runChipInfo uses v5 dashed commands and redacts MAC from stdout and stderr', async () => {
  const dir = await makeTemp()
  const fake = await makeFakeEsptool(dir)
  const res = await runChipInfo({ esptool: fake.exe, flock: 'flock', maxOutputBytes: 65536 }, '/dev/ttyUSB0', { signal: signal(), cwd: dir })
  assert.equal(res.ok, true)
  assert.match(res.output, /ESP32-P4 \(revision v1\.3\)/)
  assert.match(res.output, /Detected flash size: 16MB/)
  assert.doesNotMatch(res.output, /aa:bb:cc/)
  assert.doesNotMatch(res.output, /\bMAC\b/i)
  await rm(dir, { recursive: true, force: true })
})

test('outputByteLimit is validated', async () => {
  await assert.rejects(
    () => runMonitor({ python: 'python3', flock: 'flock', maxOutputBytes: 10, monitorMaxBytes: 65536 }, '/dev/ttyUSB0', 500, 115200, { cwd: tmpdir() }),
    /config.maxOutputBytes/,
  )
})

// ---- apply registers only chip-info + monitor (no flash/reset) ----

test('apply registers only tools with required explicit device and no bundle default', () => {
  const tools = []
  const ctx = { tools: { register: (tool) => { tools.push(tool); return () => {} } } }
  const dispose = apply(ctx)
  dispose()
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['esp32_chip_info', 'esp32_monitor'])
  for (const tool of tools) {
    assert.deepEqual(tool.parameters.required, ['device'])
    assert.equal(tool.parameters.properties.device.type, 'string')
  }
})

// ---- flash-manifest groundwork (E1.02, not wired to any tool) ----

async function makeArtifactRoot() {
  return mkdtemp(path.join(tmpdir(), 'dsh-artifact-'))
}

test('loadManifest verifies roots, size and sha256', async () => {
  const root = await makeArtifactRoot()
  const content = Buffer.from('hello firmware')
  await writeFile(path.join(root, 'app.bin'), content)
  const manifest = { segments: [{ offset: '0x10000', file: 'app.bin', sha256: sha256Hex(content), size: content.length }] }
  await writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest))

  const loaded = await loadManifest(path.join(root, 'manifest.json'), [root])
  assert.equal(loaded.segments.length, 1)
  assert.equal(loaded.segments[0].offset, '0x10000')
  assert.equal(loaded.segments[0].file, path.join(root, 'app.bin'))
  await rm(root, { recursive: true, force: true })
})

test('loadManifest rejects mismatches and out-of-root files', async () => {
  const root = await makeArtifactRoot()
  const outside = await makeTemp()
  const content = Buffer.from('hello')
  await writeFile(path.join(root, 'app.bin'), content)
  await writeFile(path.join(outside, 'other.bin'), 'x')

  const m = path.join(root, 'manifest.json')

  await writeFile(m, JSON.stringify({ segments: [{ offset: '0x0', file: 'app.bin', sha256: sha256Hex(content), size: 999 }] }))
  await assert.rejects(() => loadManifest(m, [root]), /size mismatch/)

  await writeFile(m, JSON.stringify({ segments: [{ offset: '0x0', file: 'app.bin', sha256: '0'.repeat(64), size: content.length }] }))
  await assert.rejects(() => loadManifest(m, [root]), /sha256 mismatch/)

  await writeFile(m, JSON.stringify({ segments: [{ offset: '0x0', file: '../' + path.basename(outside) + '/other.bin', sha256: sha256Hex('x'), size: 1 }] }))
  await assert.rejects(() => loadManifest(m, [root]), /outside the artifact roots/)

  await writeFile(m, JSON.stringify({ segments: [] }))
  await assert.rejects(() => loadManifest(m, [root]), /non-empty "segments"/)

  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

// ---- monitor: mock python (success path, caps, argv, isolated env) ----

async function makeFakePython(dir, dataFile) {
  const exe = path.join(dir, 'fake-python')
  const capture = path.join(dir, 'python-env.txt')
  const script = [
    '#!/bin/sh',
    `{`,
    "  printf 'arg1=%s\\n' \"$1\"",
    "  printf 'arg2=%s\\n' \"$2\"",
    "  printf 'arg4=%s\\n' \"$4\"",
    "  printf 'arg5=%s\\n' \"$5\"",
    "  printf 'arg6=%s\\n' \"$6\"",
    "  printf 'arg7=%s\\n' \"$7\"",
    "  printf 'pyenv=%s\\n' \"${PYTHONPATH:-}\"",
    `} > '${capture}'`,
    `cat '${dataFile}'`,
    'exit 0',
  ].join('\n')
  await writeFile(exe, script, { mode: 0o755 })
  return { exe, capture }
}

test('runMonitor captures output, passes -I and a sanitized env', async () => {
  const dir = await makeTemp()
  const dataFile = path.join(dir, 'serial.log')
  await writeFile(dataFile, 'boot: esp32-p4 hello\nready>\n')
  const fake = await makeFakePython(dir, dataFile)

  const prev = process.env.PYTHONPATH
  process.env.PYTHONPATH = '/tmp/poison'
  try {
    const res = await runMonitor({ python: fake.exe, flock: 'flock', monitorMaxBytes: 65536, maxOutputBytes: 65536 }, '/dev/ttyUSB0', 1000, 115200, { signal: signal(), cwd: dir })
    assert.equal(res.ok, true)
    assert.match(res.output, /boot: esp32-p4 hello/)
  } finally {
    if (prev === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = prev
  }

  const captured = await readFile(fake.capture, 'utf8')
  assert.match(captured, /arg1=-I\n/)
  assert.match(captured, /arg2=-c\n/)
  assert.match(captured, /arg4=\/dev\/ttyUSB0\n/)
  assert.match(captured, /arg5=115200\n/)
  assert.match(captured, /arg6=1000\n/)
  assert.match(captured, /arg7=65536\n/)
  assert.match(captured, /pyenv=\n/) // PYTHONPATH must not leak into the helper
  await rm(dir, { recursive: true, force: true })
})

test('runMonitor caps model-facing output via tail', async () => {
  const dir = await makeTemp()
  const dataFile = path.join(dir, 'big.log')
  await writeFile(dataFile, 'X'.repeat(12000))
  const fake = await makeFakePython(dir, dataFile)
  const res = await runMonitor({ python: fake.exe, flock: 'flock', monitorMaxBytes: 65536, maxOutputBytes: 65536 }, '/dev/ttyUSB0', 1000, 115200, { signal: signal(), cwd: dir })
  assert.equal(res.ok, true)
  assert.ok(res.output.length <= 6000, `expected <=6000 chars, got ${res.output.length}`)
  await rm(dir, { recursive: true, force: true })
})

// ---- monitor: real pyserial (skipped when the environment lacks it) ----

function pyserialAvailable() {
  return new Promise((resolve) => {
    const child = spawn('python3', ['-I', '-c', 'import serial'], { stdio: 'ignore' })
    child.on('close', (code) => resolve(code === 0))
    child.on('error', () => resolve(false))
  })
}

function ptyAvailable() {
  return new Promise((resolve) => {
    const child = spawn('python3', ['-c', 'import pty,os; pty.openpty()'], { stdio: 'ignore' })
    child.on('close', (code) => resolve(code === 0))
    child.on('error', () => resolve(false))
  })
}

test('runMonitor fails clearly on a missing device (real pyserial)', { skip: !(await pyserialAvailable()) }, async () => {
  const res = await runMonitor({ python: 'python3', flock: 'flock', monitorMaxBytes: 4096, maxOutputBytes: 65536 }, '/dev/ttyUSB0-DOES-NOT-EXIST', 300, 115200, { signal: signal(), cwd: tmpdir() })
  assert.equal(res.ok, false)
  assert.match(res.output, /serial open failed/)
})

test('runMonitor reads from a real PTY (pyserial + openpty)', { skip: !((await pyserialAvailable()) && (await ptyAvailable())) }, async () => {
  const dir = await makeTemp()
  const marker = path.join(dir, 'pty.txt')
  const fixture = [
    "import os, pty, sys, time",
    "master, slave = pty.openpty()",
    "name = os.ttyname(slave)",
    "with open(sys.argv[1], 'w') as f: f.write(name)",
    "for _ in range(30):",
    "    os.write(master, b'boot: esp32-p4 hello\\r\\n')",
    "    time.sleep(0.1)",
    "os.close(master); os.close(slave)",
  ].join('\n')
  const child = spawn('python3', ['-c', fixture, marker], { stdio: ['ignore', 'pipe', 'pipe'] })
  let slave
  for (let i = 0; i < 200; i += 1) {
    try {
      slave = (await readFile(marker, 'utf8')).trim()
      if (slave !== '') break
    } catch {}
    await sleep(25)
  }
  assert.ok(slave, 'pty fixture did not publish a slave path')
  try {
    const res = await runMonitor({ python: 'python3', flock: 'flock', monitorMaxBytes: 65536, maxOutputBytes: 65536 }, slave, 1000, 115200, { signal: signal(), cwd: dir })
    assert.equal(res.ok, true)
    assert.match(res.output, /boot: esp32-p4 hello/)
  } finally {
    child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})
