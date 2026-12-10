#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

/** 起飞前（还没停宿主、还没打包）的失败：直接退出，此时没有任何东西需要收尾。 */
function fail(message, code = 1) {
  console.error(`[ERROR] ${message}`)
  process.exit(code)
}

/**
 * 安装段里的失败：抛，而不是 process.exit。
 * process.exit 会跳过 finally —— 桌面宿主已经被关掉、临时 .tgz 已经落在仓库根目录，
 * 两者都没人收尾。抛出去让 finally 先把宿主拉起来、把包删掉，再由外层带着退出码结束。
 */
function abort(message, code = 1) {
  const error = new Error(message)
  error.exitCode = code
  throw error
}

function takeOption(name, fallback) {
  const equal = argv.find(arg => arg.startsWith(`${name}=`))
  if (equal) return equal.slice(name.length + 1)
  const index = argv.indexOf(name)
  if (index === -1) return fallback
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) fail(`${name} requires a value`)
  return value
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Usage: node scripts/install-local.mjs [options]

Options:
  --profile web|desktop|all  Target profile(s); default: all existing profiles
  --dsh <path>               DSH CLI path; default: dsh from PATH
  --dsh-home <path>          DSH home; default: DSH_HOME or ~/.dsh
  --keep-tgz                 Keep the generated archive after installation
  --no-restart               Do not quit or relaunch the desktop host automatically
  --allow-running            Install without stopping a running host (not recommended)
  --help                     Show this help

Flow: npm pack -> dsh plugin add <tgz> -> verify dependency, bundle and node_modules.`)
  process.exit(0)
}

const requestedProfile = takeOption('--profile', 'all')
if (!['web', 'desktop', 'all'].includes(requestedProfile)) fail('--profile must be web, desktop, or all')

const dshHome = path.resolve(takeOption('--dsh-home', process.env.DSH_HOME || path.join(os.homedir(), '.dsh')))
const explicitDsh = takeOption('--dsh', process.env.DSH_INSTALL_CLI || '')
const keepTgz = argv.includes('--keep-tgz')
const noRestart = argv.includes('--no-restart')
const allowRunning = argv.includes('--allow-running')

function profileDir(profile) {
  return path.join(dshHome, 'profiles', profile)
}

function existingProfiles() {
  const candidates = requestedProfile === 'all' ? ['web', 'desktop'] : [requestedProfile]
  return candidates.filter(profile => fs.existsSync(path.join(profileDir(profile), 'package.json')))
}

function commandExists(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { encoding: 'utf8', windowsHide: true })
    : spawnSync('sh', ['-lc', `command -v ${JSON.stringify(command)}`], { encoding: 'utf8' })
  return probe.status === 0
}

/** `where <name>` 的结果里挑一个能直接 spawn 的：.exe 优先，其次 .cmd/.bat。 */
function whichWindows(command) {
  const probe = spawnSync('where', [command], { encoding: 'utf8', windowsHide: true })
  if (probe.status !== 0) return null
  const lines = String(probe.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return lines.find(line => /\.exe$/i.test(line))
    || lines.find(line => /\.(cmd|bat)$/i.test(line))
    || null
}

/**
 * Windows 的 .cmd/.bat 垫片不能直接 spawn（CreateProcess 不认 PATHEXT），用 shell:true 又会把
 * 参数按空格裸拼进命令行 —— DSH_HOME 或用户名里有个空格命令就断，带个 & 就是注入。
 * npm 的垫片正文里写着真实入口（"%dp0%\node_modules\...\dsh.js"），解出来用 node 直接跑，全程 shell:false。
 */
function resolveWindowsShim(full) {
  let text
  try { text = fs.readFileSync(full, 'utf8') } catch { return null }
  const match = text.match(/"%dp0%[\\/]([^"\r\n]+\.(?:js|mjs|cjs))"/i)
    || text.match(/%dp0%[\\/]([^\s"\r\n]+\.(?:js|mjs|cjs))/i)
  if (!match) return null
  const entry = path.resolve(path.dirname(full), match[1].replace(/[\\/]/g, path.sep))
  if (!fs.existsSync(entry)) return null
  return { command: process.execPath, prefix: [entry], shell: false }
}

/**
 * 解不出 JS 入口时的退路：仍然走 cmd.exe，但每个参数都按 MSVCRT 规则加引号。
 * 引号里 & | < > ^ 不再有特殊含义，空格也不会拆参数；
 * % 在 cmd 里仍会展开 —— 这一层只能挡住空格与元字符，挡不住 %PATH% 这种写法。
 */
function quoteWindowsArg(value) {
  const text = String(value)
  let out = '"'
  let backslashes = 0
  for (const ch of text) {
    if (ch === '\\') { backslashes += 1; continue }
    if (ch === '"') { out += '\\'.repeat(backslashes * 2 + 1) + '"'; backslashes = 0; continue }
    out += '\\'.repeat(backslashes) + ch
    backslashes = 0
  }
  return out + '\\'.repeat(backslashes * 2) + '"'
}

/** Windows 上的调用形态：垫片能解成 JS 就直接 node 跑，否则走带引号的 cmd.exe。 */
function windowsInvocation(target) {
  if (/\.(cmd|bat)$/i.test(target)) {
    const direct = resolveWindowsShim(target)
    if (direct) return direct
  }
  return { command: 'cmd.exe', prefix: ['/d', '/s', '/c'], shim: target, quote: quoteWindowsArg }
}

function resolveDshInvocation(profiles) {
  if (explicitDsh) {
    const full = path.resolve(explicitDsh)
    if (!fs.existsSync(full)) abort(`DSH CLI does not exist: ${full}`)
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(full)) return windowsInvocation(full)
    if (process.platform !== 'win32' && !fs.statSync(full).mode.toString(8).endsWith('755')) {
      return { command: 'sh', prefix: [full], shell: false }
    }
    return { command: full, prefix: [], shell: false }
  }
  if (process.platform === 'darwin' && profiles.includes('desktop')) {
    const bundled = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    if (fs.existsSync(bundled)) return { command: 'sh', prefix: [bundled], shell: false }
  }
  if (process.platform === 'win32') {
    const found = whichWindows('dsh')
    if (found) return /\.exe$/i.test(found) ? { command: found, prefix: [], shell: false } : windowsInvocation(found)
  } else if (commandExists('dsh')) {
    return { command: 'dsh', prefix: [], shell: false }
  }

  if (process.platform === 'darwin') {
    const bundled = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    if (fs.existsSync(bundled)) return { command: 'sh', prefix: [bundled], shell: false }
  }
  abort('Cannot locate dsh. Put dsh in PATH or pass --dsh <path>.')
}

/** npm pack 同理：Windows 上 npm 是 npm.cmd，直接 spawn 会 ENOENT，shell:true 又有同样的裸拼问题。 */
function resolveNpmInvocation() {
  if (process.platform !== 'win32') return { command: 'npm', prefix: [], shell: false }
  const found = whichWindows('npm')
  if (found) return /\.exe$/i.test(found) ? { command: found, prefix: [], shell: false } : windowsInvocation(found)
  return windowsInvocation('npm')
}

/* ── 进程匹配 ───────────────────────────────────────────────────────────────
   原来用 `pkill -f 'DeepSeek Harness|dsh-desktop-host'`：在整条命令行里搜子串，
   任何命令行里提到这两个词的进程都会被 TERM —— 正在编辑 DSH_HOME 里文件的编辑器、
   grep、另一个终端里的 tail、CI 里跑着的无关任务。
   改成按"它到底是不是宿主"来认：可执行文件名精确等于宿主名，或者 argv[0] 是 node/electron
   这类运行时且某个参数正是宿主入口脚本（Electron-as-node + dsh-desktop-host 的真实形态）。 */
const HOST_EXE_NAMES = new Set(['dsh-desktop-host', 'DeepSeek Harness'])
const HOST_RUNTIMES = new Set(['node', 'nodejs', 'electron', 'dsh-desktop-host', 'DeepSeek Harness'])
const isHostEntry = (arg) => {
  const n = String(arg || '').replace(/\\/g, '/')
  return n.endsWith('/host-process-entry.js')
    || n.endsWith('/desktop-cli.js')
    || n.includes('/dsh-desktop-host/')
    || n.includes('/dsh-plugin-desktop/')
}
const baseName = (p) => path.basename(String(p || '').replace(/\\/g, '/').replace(/ \(deleted\)$/, ''))

/** Linux：列出真正是桌面宿主的 pid。读不到 /proc 时返回 null（调用方据此拒绝盲杀）。 */
function desktopHostPids() {
  let entries
  try { entries = fs.readdirSync('/proc') } catch { return null }
  const pids = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    let argv
    try { argv = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(x => x !== '') } catch { continue }
    if (argv.length === 0) continue
    if (argv.some(arg => arg === 'web')) continue          // `dsh web` 是 web 宿主，不是桌面宿主
    let exe = ''
    try { exe = fs.readlinkSync(`/proc/${entry}/exe`) } catch { exe = '' }
    /* exe 在真实 Linux 上就是二进制本尊；容器 / proot 里它可能指向加载器，所以 argv[0] 一起看：
       两者任一的 basename 精确等于宿主名才算，命令行里"提到"这两个词的一律不算。 */
    if (HOST_EXE_NAMES.has(baseName(exe)) || HOST_EXE_NAMES.has(baseName(argv[0]))) { pids.push(pid); continue }
    if (HOST_RUNTIMES.has(baseName(argv[0])) && argv.slice(1).some(isHostEntry)) pids.push(pid)
  }
  return pids
}

function runningTarget(profile) {
  if (process.platform === 'win32') {
    const out = spawnSync('tasklist', [], { encoding: 'utf8', windowsHide: true }).stdout || ''
    if (profile === 'desktop') return /DeepSeek Harness\.exe/i.test(out)
    return false
  }
  const out = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout || ''
  if (profile === 'desktop') {
    if (process.platform !== 'darwin') {
      const pids = desktopHostPids()
      if (pids !== null) return pids.length > 0
    }
    return /DeepSeek Harness\.app|dsh-desktop-host/i.test(out)
  }
  if (profile === 'web') return /(?:^|\s)dsh(?:\s+[^\n]*)?\sweb(?:\s|$)/m.test(out)
  return false
}

function waitUntilStopped(profile, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!runningTarget(profile)) return true
    const wait = spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},250)'], { stdio: 'ignore' })
    if (wait.error) break
  }
  return !runningTarget(profile)
}

function stopDesktopHost() {
  console.log('Desktop host is running; quitting it before installation...')
  if (process.platform === 'darwin') {
    spawnSync('osascript', ['-e', 'tell application "DeepSeek Harness" to quit'], { stdio: 'ignore' })
  } else if (process.platform === 'win32') {
    spawnSync('taskkill', ['/IM', 'DeepSeek Harness.exe'], { stdio: 'ignore', windowsHide: true })
  } else {
    const pids = desktopHostPids()
    if (pids === null) {
      const error = new Error('Cannot enumerate processes (/proc is unavailable), so the desktop host cannot be stopped safely. Quit DeepSeek Harness manually and run the installer again.')
      error.hostUntouched = true
      throw error
    }
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM') } catch { /* 已经退出 */ }
    }
  }
  if (!waitUntilStopped('desktop')) abort('DeepSeek Harness did not exit within 15 seconds. Quit it manually and run the installer again.')
  console.log('Desktop host stopped.')
}

function startDesktopHost() {
  console.log('Restarting DeepSeek Harness...')
  if (process.platform === 'darwin') {
    const result = spawnSync('open', ['-a', 'DeepSeek Harness'], { stdio: 'ignore' })
    if (result.status !== 0) abort('Installation succeeded, but DeepSeek Harness could not be reopened. Start it manually.')
    return
  }
  if (process.platform === 'win32') {
    const candidates = [
      process.env.DSH_DESKTOP_EXE,
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    ].filter(Boolean)
    const executable = candidates.find(candidate => fs.existsSync(candidate))
    if (!executable) {
      console.log('Installation succeeded. Start DeepSeek Harness manually.')
      return
    }
    const child = spawnSync('cmd', ['/c', 'start', '', executable], { stdio: 'ignore', windowsHide: true })
    if (child.status !== 0) console.log('Installation succeeded. Start DeepSeek Harness manually.')
    return
  }
  console.log('Installation succeeded. Start the desktop host manually.')
}

function run(command, args, options = {}) {
  const printable = [command, ...args].map(value => JSON.stringify(value)).join(' ')
  console.log(`> ${printable}`)
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    shell: options.shell || false,
    windowsHide: true,
    /* cmd.exe 退路：整条命令行由我们自己加好引号，Node 不要再包一层。 */
    windowsVerbatimArguments: options.windowsVerbatimArguments === true,
    env: { ...process.env, DSH_HOME: dshHome },
  })
  if (result.error) abort(`${printable}: ${result.error.message}`)
  if (result.status !== 0) {
    if (options.capture) {
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
    abort(`Command failed with exit code ${result.status}: ${printable}`, result.status || 1)
  }
  return result
}

/** 按调用形态跑：直连（node 入口 / .exe / sh）原样传参；cmd.exe 退路拼成一条带引号的命令行。 */
function runInvocation(invocation, args, options = {}) {
  if (invocation.shim) {
    const line = '"' + [invocation.shim, ...args].map(invocation.quote).join(' ') + '"'
    return run(invocation.command, [...invocation.prefix, line], { ...options, windowsVerbatimArguments: true })
  }
  return run(invocation.command, [...invocation.prefix, ...args], { ...options, shell: invocation.shell })
}

function packArchive(npmInvocation) {
  const result = runInvocation(npmInvocation, ['pack', '--json'], { cwd: repoRoot, capture: true })
  let report
  try {
    report = JSON.parse(result.stdout)
  } catch {
    abort(`npm pack returned invalid JSON:\n${result.stdout}`)
  }
  const filename = report?.[0]?.filename
  if (typeof filename !== 'string' || !filename.endsWith('.tgz')) abort('npm pack did not report a .tgz filename')
  const temporaryArchive = path.resolve(repoRoot, filename)
  if (!fs.existsSync(temporaryArchive)) abort(`npm pack archive was not created: ${temporaryArchive}`)

  const packageStore = path.join(dshHome, 'plugins', 'packages')
  try {
    fs.mkdirSync(packageStore, { recursive: true })
    const archive = path.join(packageStore, filename)
    fs.copyFileSync(temporaryArchive, archive)
    if (!keepTgz) fs.rmSync(temporaryArchive)
    return { archive, packageReport: report[0], temporaryArchive }
  } catch (error) {
    /* 拷贝失败时外层的 temporaryArchive 还没赋值，finally 收不掉 —— 这里先把它删了。 */
    if (!keepTgz) {
      try { fs.rmSync(temporaryArchive, { force: true }) } catch { /* 删不掉就留着 */ }
    }
    throw error
  }
}

function installProfile(invocation, profile, archive) {
  console.log(`\nTG @xiaomajiang9919`)
  console.log(`Installing profile: ${profile}`)
  runInvocation(invocation, ['plugin', '--profile', profile, 'add', archive])
}

function verifyProfile(profile) {
  const manifestPath = path.join(profileDir(profile), 'package.json')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    abort(`Cannot read ${manifestPath}: ${error && error.message ? error.message : error}`)
  }
  const dependency = manifest.dependencies?.['dsh-purge-safe']
  const bundleCount = Array.isArray(manifest.dsh?.profile?.bundles)
    ? manifest.dsh.profile.bundles.filter(name => name === 'dsh-purge-safe').length
    : 0
  const installedManifest = path.join(profileDir(profile), 'node_modules', 'dsh-purge-safe', 'package.json')

  const checks = [
    ['dependency exists', typeof dependency === 'string'],
    ['dependency is not link:', typeof dependency === 'string' && !dependency.startsWith('link:')],
    ['bundle enabled exactly once', bundleCount === 1],
    ['installed package exists', fs.existsSync(installedManifest)],
  ]
  for (const [label, passed] of checks) console.log(`${passed ? 'PASS' : 'FAIL'} ${profile}: ${label}`)
  if (checks.some(([, passed]) => !passed)) abort(`Verification failed for profile ${profile}`)

  let installed
  try {
    installed = JSON.parse(fs.readFileSync(installedManifest, 'utf8'))
  } catch (error) {
    abort(`Cannot read ${installedManifest}: ${error && error.message ? error.message : error}`)
  }
  return { profile, dependency, version: installed.version }
}

console.log('TG @xiaomajiang9919')
console.log('Building dsh-purge-safe local package')

const profiles = existingProfiles()
if (profiles.length === 0) fail(`No requested profile exists under ${path.join(dshHome, 'profiles')}`)
let restartDesktop = false
let completed = false
let failure = null
let archive
let temporaryArchive
let packageReport
const results = []
try {
  for (const profile of profiles) {
    if (!runningTarget(profile) || allowRunning) continue
    if (profile === 'desktop' && !noRestart) {
      /* 先记账再停：停到一半失败（没在 15 秒内退干净）也要由 finally 把宿主拉起来。 */
      restartDesktop = true
      stopDesktopHost()
      continue
    }
    const option = profile === 'desktop' ? 'Remove --no-restart or quit it manually.' : 'Stop it manually.'
    abort(`The ${profile} host is running. ${option} Use --allow-running only if you accept session reloads.`)
  }

  const invocation = resolveDshInvocation(profiles)
  const npmInvocation = resolveNpmInvocation()
  const packed = packArchive(npmInvocation)
  archive = packed.archive
  temporaryArchive = packed.temporaryArchive
  packageReport = packed.packageReport
  console.log(`Packed: ${archive}`)
  console.log(`Package: ${packageReport.name}@${packageReport.version}`)

  for (const profile of profiles) {
    installProfile(invocation, profile, archive)
    results.push(verifyProfile(profile))
  }
  completed = true
} catch (error) {
  failure = error
  /* 压根没动手停宿主（枚举不出进程）就别多此一举去拉它。 */
  if (error && error.hostUntouched === true) restartDesktop = false
  console.error(`[ERROR] ${error && error.message ? error.message : error}`)
} finally {
  if (!keepTgz && temporaryArchive && fs.existsSync(temporaryArchive)) fs.rmSync(temporaryArchive)
  if (restartDesktop && !completed) {
    try {
      startDesktopHost()
    } catch (error) {
      console.error(`[ERROR] ${error && error.message ? error.message : error}`)
      failure = failure || error
    }
  }
}
if (failure) process.exit(failure.exitCode || 1)

console.log('\nTG @xiaomajiang9919')
console.log('Installation and verification finished')
for (const result of results) {
  console.log(`- ${result.profile}: dsh-purge-safe@${result.version} (${result.dependency})`)
}
if (restartDesktop) {
  try {
    startDesktopHost()
  } catch (error) {
    console.error(`[ERROR] ${error && error.message ? error.message : error}`)
    process.exit(error && error.exitCode ? error.exitCode : 1)
  }
}
console.log(restartDesktop
  ? 'DeepSeek Harness was reopened. Open dsh-purge-safe -> Clean -> Apply.'
  : 'Start each installed host, then open dsh-purge-safe -> Clean -> Apply.')
