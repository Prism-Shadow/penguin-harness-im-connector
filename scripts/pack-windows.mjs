// Local redistribution only. Copy the trusted runtimes named by the operator,
// never resolve Electron from a user's profile or ship a Node installation tree.
import { join, dirname, basename, resolve } from 'node:path'
import {
  copyFileSync, constants, mkdirSync, mkdtempSync, writeFileSync, readFileSync,
  lstatSync, readdirSync, renameSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { verifyDesktop } from './desktop-integrity.mjs'
import assert from 'node:assert/strict'

const [source, electronPath, target, ...extra] = process.argv.slice(2)
assert.ok(process.platform === 'win32' && process.arch === 'x64')
assert.ok(Number(process.versions.node.split('.')[0]) >= 24)
assert.ok(source && electronPath && target && !extra.length,
  'pack-windows <desktop-runtime> <electron.exe> <new-directory>')
const runtime = resolve(source), dest = resolve(target)
const exe = resolve(electronPath), electron = dirname(exe)
assert.equal(basename(exe), 'electron.exe')
assert.equal(basename(process.execPath), 'node.exe')
const version = readFileSync(join(electron, 'version'), 'utf8').trim()
assert.match(version, /^\d+\.\d+\.\d+$/)
const receipt = verifyDesktop(runtime)
const fresh = () => assert.ok(!lstatSync(dest, { throwIfNoEntry: false }), 'output_exists')
fresh()
const tmp = mkdtempSync(join(dirname(dest), '.' + basename(dest) + '-'))
const binaries = {}
function stage(file, name, record = true) {
  const stat = lstatSync(file)
  assert.ok(stat.isFile() && stat.size < 512 * 1024 * 1024)
  const output = join(tmp, name)
  mkdirSync(dirname(output), { recursive: true })
  copyFileSync(file, output, constants.COPYFILE_EXCL)
  if (record) binaries[name] = createHash('sha256').update(readFileSync(output)).digest('hex')
}

for (const file of ['node.exe', 'LICENSE'])
  stage(join(dirname(process.execPath), file), 'node/' + file)
for (const file of [
  'electron.exe', 'version', 'LICENSE', 'LICENSES.chromium.html',
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
  'dxil.dll', 'ffmpeg.dll', 'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll', 'resources.pak',
  'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader_icd.json',
  'vk_swiftshader.dll', 'vulkan-1.dll', 'resources/default_app.asar',
]) stage(join(electron, file), 'electron/' + file)
for (const file of readdirSync(join(electron, 'locales')).sort()) {
  assert.match(file, /^[A-Za-z0-9_-]+\.pak$/)
  stage(join(electron, 'locales', file), 'electron/locales/' + file)
}
assert.ok(binaries['electron/locales/zh-CN.pak'])
for (const file of Object.keys(receipt.files))
  stage(join(runtime, file), 'runtime/' + file, false)
stage(join(runtime, 'desktop.json'), 'runtime/desktop.json')
assert.deepEqual(verifyDesktop(join(tmp, 'runtime')), receipt)

const put = (file, lines) => writeFileSync(join(tmp, file), lines.join('\r\n') + '\r\n', { flag: 'wx' })
put('使用说明.md', [readFileSync(new URL('../docs/WINDOWS.md', import.meta.url), 'utf8').trim()])
put('open.ps1', ['\ufeff' + readFileSync(new URL('windows-open.ps1', import.meta.url), 'utf8').trim()])
put('启动 Penguin QQ.cmd', [
  '@echo off', 'setlocal',
  '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -File "%~dp0open.ps1" -AllowQQAndModel',
])
put('离线检查.cmd', [
  '@echo off', 'setlocal', 'pushd "%~dp0runtime" || exit /b 1',
  '"..\\node\\node.exe" preview\\check.mjs . .\\plugin --offline --sharing --media --continuity',
  'set "result=%errorlevel%"', 'if "%result%"=="0" (echo PASSED) else (echo FAILED)',
  'popd', 'if not "%~1"=="--check" pause', 'exit /b %result%',
])
put('windows.json', [JSON.stringify({ arch: process.arch, node: process.versions.node,
  electron: version, plugin: receipt.plugin, binaries }, null, 2)])
fresh()
renameSync(tmp, dest)
console.log(JSON.stringify({ windows: process.arch, node: process.versions.node, electron: version,
  runtime: receipt.plugin, files: Object.keys(receipt.files).length }))
