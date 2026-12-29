import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  redact,
  offsetOf,
  isSerialTtyName,
  resolveDevice,
  resolveExecutable,
  acquireDeviceLock,
  withDeviceLock,
  runProcess,
  runChipInfo,
  runReset,
  runFlash,
  loadManifest,
  runMonitor,
  flashTool,
} from '../index.js'

const signal = () => new AbortController().signal
const INDEX_ABS = fileURLToPath(new URL('../index.js', import.meta.url))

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

// ---- device resolution ----

test('resolveDevice accepts the real serial device', async () => {
  try {
    await stat('/dev/ttyUSB0')
  } catch {
    return // no device on this host; nothing to assert
  }
  const real = await resolveDevice({}, { device: '/dev/ttyUSB0', allowedDevices: [] })
  assert.equal(real, '/dev/ttyUSB0')
})

test('resolveDevice rejects missing, non-serial, non-/dev and unconfigured devices', async () => {
  await assert.rejects(
    () => resolveDevice({}, { device: '/dev/ttyUSB9', allowedDevices: [] }),
    /not found or disconnected/,
  )
  await assert.rejects(
    () => resolveDevice({}, { device: '/dev/null', allowedDevices: [] }),
    /not a serial TTY/,
  )
  await assert.rejects(
    () => resolveDevice({ device: '/etc/passwd' }, { device: '/etc/passwd', allowedDevices: [] }),
    /must be an absolute path under \/dev/,
  )
  await assert.rejects(
    () => resolveDevice({}, { device: undefined, allowedDevices: [] }),
    /no device configured/,
  )
})

test('resolveDevice enforces the owner allowlist', async () => {
  try {
    await stat('/dev/ttyUSB0')
  } catch {
    return
  }
  // config.device is NOT a serial TTY but sits in the allowlist; the chosen
  // device must resolve to a path listed there.
  await assert.rejects(
    () => resolveDevice({ device: '/dev/ttyUSB0' }, { device: '/dev/null', allowedDevices: [] }),
    /not in the owner-configured allowlist/,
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

// ---- cross-process lock ----

test('lock is exclusive within a process and recovers from stale locks', async () => {
  const lockDir = await makeTemp()
  const key = '/dev/testlock0'
  const first = await acquireDeviceLock(key, 'holder-a', lockDir)
  assert.equal(first.ok, true)
  await assert.rejects(() => withDeviceLock(key, 'holder-b', lockDir, async () => {}), /device is busy/)
  await first.release()

  // stale lock (dead pid) is reclaimed
  const { acquireDeviceLock: _ignored } = await import('../index.js')
  const stalePath = path.join(lockDir, `dsh-esp32-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.lock`)
  await writeFile(stalePath, JSON.stringify({ pid: 999999999, label: 'dead', since: 0 }))
  const reclaimed = await acquireDeviceLock(key, 'holder-c', lockDir)
  assert.equal(reclaimed.ok, true)
  await reclaimed.release()
  await rm(lockDir, { recursive: true, force: true })
})

test('lock is cross-process (two independent Node processes)', async () => {
  const lockDir = await makeTemp()
  const key = '/dev/testlock-cross'
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', `
      const { acquireDeviceLock } = await import(${JSON.stringify(INDEX_ABS)})
      const lock = await acquireDeviceLock(${JSON.stringify(key)}, 'child', ${JSON.stringify(lockDir)})
      if (!lock.ok) { console.log('BUSY_AT_START'); process.exit(3) }
      console.log('ACQUIRED')
      await new Promise((r) => setTimeout(r, 1500))
      await lock.release()
      console.log('RELEASED')
    `],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let childOut = ''
  child.stdout.on('data', (c) => { childOut += c.toString() })
  // wait until the child reports ACQUIRED
  for (let i = 0; i < 100 && !childOut.includes('ACQUIRED'); i += 1) await sleep(30)
  assert.match(childOut, /ACQUIRED/)

  const contended = await acquireDeviceLock(key, 'parent', lockDir)
  assert.equal(contended.ok, false)

  await new Promise((resolve) => child.once('close', resolve))
  const after = await acquireDeviceLock(key, 'parent-2', lockDir)
  assert.equal(after.ok, true)
  await after.release()
  await rm(lockDir, { recursive: true, force: true })
})

// ---- runProcess waits for child exit before resolving ----

test('runProcess waits for the child to exit before resolving on timeout', async () => {
  const childScript = 'setInterval(() => {}, 1000)'
  const result = await runProcess(process.execPath, ['-e', childScript], { timeoutMs: 300, signal: signal() })
  assert.equal(result.timedOut, true)
  assert.ok(Number.isInteger(result.pid), 'expected a child pid')
  // the child must be reaped (ESRCH) by the time runProcess resolves
  let alive = true
  for (let i = 0; i < 50; i += 1) {
    try {
      process.kill(result.pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') {
        alive = false
        break
      }
    }
    await sleep(10)
  }
  assert.equal(alive, false, 'child must be reaped before runProcess resolves')
})

// ---- strict mock esptool (rejects anything not valid in esptool v5) ----

async function makeFakeEsptool(dir) {
  const exe = path.join(dir, 'fake-esptool')
  const capture = path.join(dir, 'capture.txt')
  const script = [
    '#!/bin/sh',
    'for a in "$@"; do',
    '  case "$a" in',
    '    --verify|erase-flash|erase_flash|--erase-all|chip_id|flash_id|write_flash)',
    '      echo "UNSUPPORTED: $a" >&2; exit 9 ;;',
    '  esac',
    'done',
    'for a in "$@"; do',
    '  if [ "$a" = "chip-id" ]; then',
    "    printf 'esptool v5.2.0\\nChip is ESP32-P4 (revision v1.3)\\nFeatures: Dual Core + LP Core, 400 MHz\\nCrystal is 40MHz\\nMAC: aa:bb:cc:dd:ee:ff\\n'",
    '    exit 0',
    '  elif [ "$a" = "flash-id" ]; then',
    "    printf 'Manufacturer: c8\\nDevice: 4018\\nDetected flash size: 16MB\\n'",
    '    exit 0',
    '  elif [ "$a" = "run" ]; then',
    "    printf 'Hard resetting via RTS pin...\\n'",
    '    exit 0',
    '  elif [ "$a" = "write-flash" ]; then',
    `    printf '%s\\n' "$@" > '${capture}'`,
    "    printf 'Wrote firmware\\n'",
    '    exit 0',
    '  fi',
    'done',
    "printf 'no recognized command\\n'",
    'exit 1',
  ].join('\n')
  await writeFile(exe, script, { mode: 0o755 })
  return { exe, capture }
}

test('runChipInfo uses v5 dashed commands and redacts MAC', async () => {
  const dir = await makeTemp()
  const fake = await makeFakeEsptool(dir)
  const res = await runChipInfo({ esptool: fake.exe, chip: undefined, maxOutputBytes: 65536 }, '/dev/ttyUSB0', { signal: signal(), cwd: dir })
  assert.equal(res.ok, true)
  assert.match(res.output, /ESP32-P4 \(revision v1\.3\)/)
  assert.match(res.output, /Detected flash size: 16MB/)
  assert.doesNotMatch(res.output, /aa:bb:cc/)
  assert.doesNotMatch(res.output, /\bMAC\b/i)
  await rm(dir, { recursive: true, force: true })
})

test('runReset uses the v5 run command', async () => {
  const dir = await makeTemp()
  const fake = await makeFakeEsptool(dir)
  const res = await runReset({ esptool: fake.exe }, '/dev/ttyUSB0', { signal: signal(), cwd: dir })
  assert.equal(res.ok, true)
  await rm(dir, { recursive: true, force: true })
})

// ---- flash manifest ----

async function makeArtifactRoot() {
  const root = await makeTemp()
  return root
}

function manifestJson(segments) {
  return JSON.stringify({ segments })
}

async function writeArtifact(root, name, content) {
  await writeFile(path.join(root, name), content)
  return { file: name, size: content.length, sha256: sha256Hex(content) }
}

test('loadManifest verifies roots, size and sha256', async () => {
  const root = await makeArtifactRoot()
  const app = await writeArtifact(root, 'app.bin', Buffer.from('hello firmware'))
  const manifest = {
    segments: [{ offset: '0x10000', file: app.file, sha256: app.sha256, size: app.size }],
  }
  await writeFile(path.join(root, 'manifest.json'), manifestJson(manifest.segments))

  const loaded = await loadManifest(path.join(root, 'manifest.json'), [root])
  assert.equal(loaded.segments.length, 1)
  assert.equal(loaded.segments[0].offset, '0x10000')
  assert.equal(loaded.segments[0].file, path.join(root, 'app.bin'))
  await rm(root, { recursive: true, force: true })
})

test('loadManifest rejects manifest outside roots, bad segments and mismatches', async () => {
  const root = await makeArtifactRoot()
  const outside = await makeTemp()
  const app = await writeArtifact(root, 'app.bin', Buffer.from('hello'))

  // manifest outside roots
  const outsideManifest = path.join(outside, 'm.json')
  await writeFile(outsideManifest, manifestJson([{ offset: '0x0', file: 'app.bin', sha256: app.sha256, size: app.size }]))
  await assert.rejects(() => loadManifest(outsideManifest, [root]), /not inside an owner-configured artifact root/)

  // file outside roots
  const outsideFile = path.join(outside, 'other.bin')
  await writeFile(outsideFile, 'x')
  const mFile = path.join(root, 'm.json')
  await writeFile(mFile, manifestJson([{ offset: '0x0', file: '../' + path.basename(outside) + '/other.bin', sha256: sha256Hex('x'), size: 1 }]))
  await assert.rejects(() => loadManifest(mFile, [root]), /outside the artifact roots/)

  // size mismatch
  await writeFile(mFile, manifestJson([{ offset: '0x0', file: 'app.bin', sha256: app.sha256, size: 999 }]))
  await assert.rejects(() => loadManifest(mFile, [root]), /size mismatch/)

  // sha256 mismatch
  await writeFile(mFile, manifestJson([{ offset: '0x0', file: 'app.bin', sha256: '0'.repeat(64), size: app.size }]))
  await assert.rejects(() => loadManifest(mFile, [root]), /sha256 mismatch/)

  // empty segments
  await writeFile(mFile, manifestJson([]))
  await assert.rejects(() => loadManifest(mFile, [root]), /non-empty "segments"/)

  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

test('runFlash builds a single v5 write-flash argv and never erases', async () => {
  const dir = await makeTemp()
  const root = await makeArtifactRoot()
  const fake = await makeFakeEsptool(dir)
  const app = await writeArtifact(root, 'app.bin', Buffer.from('hello'))
  const manifest = path.join(root, 'manifest.json')
  await writeFile(manifest, manifestJson([{ offset: '0x10000', file: 'app.bin', sha256: app.sha256, size: app.size }]))

  const res = await runFlash({ esptool: fake.exe, artifactRoots: [root], maxOutputBytes: 65536 }, '/dev/ttyUSB0', manifest, { signal: signal(), cwd: dir })
  assert.equal(res.ok, true)

  const captured = await readFile(fake.capture, 'utf8')
  assert.match(captured, /write-flash/)
  assert.match(captured, /0x10000/)
  assert.match(captured, /app\.bin/)
  assert.doesNotMatch(captured, /--verify|erase|chip_id|flash_id|write_flash/)
  await rm(dir, { recursive: true, force: true })
  await rm(root, { recursive: true, force: true })
})

test('flashTool refuses while allowFlash is false or artifactRoots is empty', async () => {
  const tool = flashTool({}, { allowFlash: false, device: '/dev/ttyUSB0', artifactRoots: ['/tmp'] })
  const refused = await tool.execute({ manifest: '/tmp/m.json' }, { signal: signal() })
  assert.equal(refused.ok, false)
  assert.match(refused.summary, /disabled/)

  const noRoots = flashTool({}, { allowFlash: true, device: '/dev/ttyUSB0', artifactRoots: [] })
  await assert.rejects(() => noRoots.execute({ manifest: '/tmp/m.json' }, { signal: signal() }), /no artifact roots configured/)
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
    const res = await runMonitor({ python: fake.exe, monitorMaxBytes: 65536, maxOutputBytes: 65536 }, '/dev/ttyUSB0', 1000, 115200, { signal: signal(), cwd: dir })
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
  const res = await runMonitor({ python: fake.exe, monitorMaxBytes: 65536, maxOutputBytes: 65536 }, '/dev/ttyUSB0', 1000, 115200, { signal: signal(), cwd: dir })
  assert.equal(res.ok, true)
  assert.ok(res.output.length <= 6000, `expected <=6000 chars, got ${res.output.length}`)
  await rm(dir, { recursive: true, force: true })
})

// ---- monitor: real pyserial (skipped when the environment lacks it) ----

function pyserialAvailable() {
  return new Promise((resolve) => {
    const child = spawn('python3', ['-c', 'import serial'], { stdio: 'ignore' })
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
  const res = await runMonitor({ python: 'python3', monitorMaxBytes: 4096, maxOutputBytes: 65536 }, '/dev/ttyUSB0-DOES-NOT-EXIST', 300, 115200, { signal: signal(), cwd: tmpdir() })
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
    const res = await runMonitor({ python: 'python3', monitorMaxBytes: 65536, maxOutputBytes: 65536 }, slave, 1000, 115200, { signal: signal(), cwd: dir })
    assert.equal(res.ok, true)
    assert.match(res.output, /boot: esp32-p4 hello/)
  } finally {
    child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})
