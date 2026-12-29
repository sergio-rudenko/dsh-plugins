import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  stripMac,
  offsetOf,
  firmwareOf,
  resolveDevice,
  acquireDeviceLock,
  releaseDeviceLock,
  withDeviceLock,
  runChipInfo,
  runFlash,
  runReset,
  runMonitor,
  flashTool,
} from '../index.js'

const signal = () => new AbortController().signal

async function makeFakeEsptool(dir) {
  const exe = path.join(dir, 'fake-esptool')
  const capture = path.join(dir, 'capture.txt')
  const script = [
    '#!/bin/sh',
    'for a in "$@"; do',
    '  if [ "$a" = "chip_id" ]; then',
    "    printf 'esptool v5.2.0\\nChip is ESP32-P4 (revision v1.3)\\nFeatures: Dual Core + LP Core, 400 MHz\\nCrystal is 40MHz\\nMAC: aa:bb:cc:dd:ee:ff\\n'",
    '    exit 0',
    '  elif [ "$a" = "flash_id" ]; then',
    "    printf 'Manufacturer: c8\\nDevice: 4018\\nDetected flash size: 16MB\\n'",
    '    exit 0',
    '  elif [ "$a" = "run" ]; then',
    "    printf 'Hard resetting via RTS pin...\\n'",
    '    exit 0',
    '  elif [ "$a" = "write_flash" ]; then',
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

async function makeTemp() {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-esp32-test-'))
  return dir
}

// ---- pure helpers ----

test('stripMac removes MAC lines and keeps chip/flash facts', () => {
  const input = [
    'esptool v5.2.0',
    'Chip is ESP32-P4 (revision v1.3)',
    'MAC: aa:bb:cc:dd:ee:ff',
    'Base MAC: aa:bb:cc:dd:ee:ff',
    'Crystal is 40MHz',
  ].join('\n')
  const out = stripMac(input)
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

test('firmwareOf resolves paths and enforces extension/regular-file', async () => {
  const dir = await makeTemp()
  await writeFile(path.join(dir, 'app.bin'), 'x')
  await mkdir(path.join(dir, 'dir.bin'))
  await writeFile(path.join(dir, 'note.txt'), 'x')

  const abs = await firmwareOf(dir, 'app.bin')
  assert.equal(abs, path.join(dir, 'app.bin'))
  await assert.rejects(() => firmwareOf(dir, 'note.txt'), /must end with/)
  await assert.rejects(() => firmwareOf(dir, 'missing.bin'), /not found or not a regular file/)
  await assert.rejects(() => firmwareOf(dir, 'dir.bin'), /not found or not a regular file/)
  await rm(dir, { recursive: true, force: true })
})

// ---- device resolution ----

test('resolveDevice accepts an allowed char device and rejects others', async () => {
  const real = await resolveDevice({}, { device: '/dev/null', allowedDevices: [] })
  assert.equal(real, '/dev/null')

  await assert.rejects(
    () => resolveDevice({ device: '/dev/zero' }, { device: '/dev/null', allowedDevices: [] }),
    /not in the owner-configured allowlist/,
  )
  await assert.rejects(
    () => resolveDevice({}, { device: '/dev/ttyUSB0-DOES-NOT-EXIST', allowedDevices: [] }),
    /device not found/,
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

// ---- device lock ----

test('device lock serializes and releases', async () => {
  acquireDeviceLock('/dev/null', 'holder-a')
  await assert.rejects(
    () => withDeviceLock('/dev/null', 'holder-b', async () => {}),
    /device is busy/,
  )
  releaseDeviceLock('/dev/null')
  const result = await withDeviceLock('/dev/null', 'holder-c', async () => 'done')
  assert.equal(result, 'done')
})

// ---- esptool operations (mock) ----

test('runChipInfo redacts MAC and reports flash size', async () => {
  const dir = await makeTemp()
  const fake = await makeFakeEsptool(dir)
  const res = await runChipInfo({ esptool: fake.exe, chip: undefined }, '/dev/null', { signal: signal() })
  assert.equal(res.ok, true)
  assert.match(res.output, /ESP32-P4 \(revision v1\.3\)/)
  assert.match(res.output, /Detected flash size: 16MB/)
  assert.doesNotMatch(res.output, /aa:bb:cc/)
  assert.doesNotMatch(res.output, /\bMAC\b/i)
  await rm(dir, { recursive: true, force: true })
})

test('runReset succeeds via the run command', async () => {
  const dir = await makeTemp()
  const fake = await makeFakeEsptool(dir)
  const res = await runReset({ esptool: fake.exe }, '/dev/null', { signal: signal() })
  assert.equal(res.ok, true)
  await rm(dir, { recursive: true, force: true })
})

test('flashTool refuses while allowFlash is false', async () => {
  const tool = flashTool({}, { allowFlash: false, device: '/dev/null' })
  const res = await tool.execute({ firmware: '/tmp/x.bin', offset: '0x0' }, { signal: signal() })
  assert.equal(res.ok, false)
  assert.match(res.summary, /disabled/)
})

test('runFlash builds a correct esptool argv (mock capture)', async () => {
  const dir = await makeTemp()
  const fake = await makeFakeEsptool(dir)
  const fw = path.join(dir, 'app.bin')
  await writeFile(fw, 'x')

  const tool = flashTool({}, { allowFlash: true, device: '/dev/null', esptool: fake.exe })
  const res = await tool.execute({ firmware: fw, offset: '0x10000', verify: true }, { signal: signal() })
  assert.equal(res.ok, true)

  const captured = await readFile(fake.capture, 'utf8')
  assert.match(captured, /write_flash/)
  assert.match(captured, /0x10000/)
  assert.match(captured, /app\.bin/)
  assert.match(captured, /--verify/)
  assert.doesNotMatch(captured, /erase_flash|erase-all/)
  await rm(dir, { recursive: true, force: true })
})

// ---- serial monitor (mock python for the success path; real pyserial for the failure path) ----

// A fake `python3` that records its argv and cats a pre-written data file to
// stdout, emulating the serial helper. The sandbox blocks pty creation, so the
// success path is exercised through this mock; the real pyserial open path is
// covered by the "missing device" test below.
async function makeFakePython(dir, dataFile) {
  const exe = path.join(dir, 'fake-python')
  const capture = path.join(dir, 'python-argv.txt')
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > '${capture}'`,
    `cat '${dataFile}'`,
    'exit 0',
  ].join('\n')
  await writeFile(exe, script, { mode: 0o755 })
  return { exe, capture }
}

test('runMonitor captures serial output from the helper', async () => {
  const dir = await makeTemp()
  const dataFile = path.join(dir, 'serial.log')
  await writeFile(dataFile, 'boot: esp32-p4 hello\nready>\n')
  const fake = await makeFakePython(dir, dataFile)

  const res = await runMonitor({ python: fake.exe, monitorMaxBytes: 65536 }, '/dev/ttyUSB0', 1000, 115200, { signal: signal() })
  assert.equal(res.ok, true)
  assert.match(res.output, /boot: esp32-p4 hello/)

  const argv = await readFile(fake.capture, 'utf8')
  assert.match(argv, /-c/)
  assert.match(argv, /\/dev\/ttyUSB0/)
  assert.match(argv, /115200/)
  assert.match(argv, /1000/)
  assert.match(argv, /65536/)
  await rm(dir, { recursive: true, force: true })
})

test('runMonitor caps model-facing output via tail', async () => {
  const dir = await makeTemp()
  const dataFile = path.join(dir, 'big.log')
  await writeFile(dataFile, 'X'.repeat(12000))
  const fake = await makeFakePython(dir, dataFile)

  const res = await runMonitor({ python: fake.exe, monitorMaxBytes: 65536 }, '/dev/ttyUSB0', 1000, 115200, { signal: signal() })
  assert.equal(res.ok, true)
  assert.ok(res.output.length <= 6000, `expected <=6000 chars, got ${res.output.length}`)
  await rm(dir, { recursive: true, force: true })
})

test('runMonitor fails clearly on a missing device (real pyserial)', async () => {
  const res = await runMonitor({ python: 'python3', monitorMaxBytes: 4096 }, '/dev/ttyUSB0-DOES-NOT-EXIST', 300, 115200, { signal: signal() })
  assert.equal(res.ok, false)
  assert.match(res.output, /serial open failed/)
})
