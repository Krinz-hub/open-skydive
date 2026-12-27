// Disposable GitHub-hosted Windows 11 only. No account, microphone or model calls.
// node tools/win11-check.mjs codex | upgrade <old.exe> <0.6.6.exe> <0.6.7.exe>
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createCodexBootstrapController } from '../desktop/codex-bootstrap.mjs'
import { readCodexStatus } from '../desktop/codex-planner.mjs'

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const [mode, ...files] = process.argv.slice(2)
const temp = mkdtempSync(join(tmpdir(), 'win11-'))
const ps = (script) => execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim()
console.log(ps('(Get-CimInstance Win32_OperatingSystem).Caption'), process.arch)

if (mode === 'codex') {
  const userDataDir = join(temp, 'user')
  mkdirSync(userDataDir)
  const prepared = await createCodexBootstrapController({ userDataDir }).prepare()
  console.log('Official sign-in component', prepared)
  assert.equal(prepared.ok, true)
  const failed = []
  for (const [name, config] of Object.entries({
    clean: '',
    mcp: '[mcp_servers.docs]\ncommand = "cmd"\n',
    provider: 'model_provider = "proxy"\n[model_providers.proxy]\nname = "p"\nbase_url = "https://proxy.example/v1"\n',
    'dotted MCP': '[mcp_servers."my.server"]\ncommand = "cmd"\n',
    profile: 'profile = "work"\n[profiles.work]\nmodel = "gpt-5.5"\n',
    sandbox: '[windows]\nsandbox = "elevated"\n',
  })) {
    const home = mkdtempSync(join(temp, 'codex-'))
    writeFileSync(join(home, 'config.toml'), config)
    const status = await readCodexStatus({ userDataDir, env: { ...process.env, CODEX_HOME: home } })
    console.log(name, status.binarySource, status.cliVersion, status.code, status.check || '')
    if (!status.isolated || status.code !== 'codexUnauthenticated') failed.push(name)
  }
  assert.deepEqual(failed, [])
  process.exit(0)
}

const [old, current, next] = files.map((file) => resolve(file))
const app = join(process.env.LOCALAPPDATA, 'Programs', 'Open Skydive', 'Open Skydive.exe')
const profile = join(temp, 'profile')
const installed = () => ps('(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OpenSkydive).DisplayVersion')
const install = (file) => execFileSync(file, ['/S'], { stdio: 'inherit', timeout: 240000 })
const stop = () => ps("Get-Process 'Open Skydive' -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2")

let offered
const server = createServer((req, res) => {
  const base = `http://127.0.0.1:${server.address().port}/releases`
  const name = `Open-Skydive-${offered.version}-windows-x64.exe`
  if (req.url.endsWith('/latest.json')) {
    const sha256 = createHash('sha256').update(readFileSync(offered.file)).digest('hex')
    res.end(JSON.stringify({
      version: offered.version,
      releaseUrl: `${base}/tag/v${offered.version}`,
      assets: { 'win32-x64-installer': { name, url: `${base}/download/v${offered.version}/${name}`, sha256 } },
    }))
  } else if (req.url.endsWith('/' + name)) {
    res.setHeader('content-length', statSync(offered.file).size)
    createReadStream(offered.file).pipe(res)
  } else res.end('ok')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')

// Launch outside Playwright so the updater can outlive the app, as it does for users.
async function launch() {
  const child = spawn(app, ['--user-data-dir=' + profile, '--disable-gpu', '--remote-debugging-port=0'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, SKYDIVE_SPEECH_WARMUP: '0', SKYDIVE_UPDATE_URL: `http://127.0.0.1:${server.address().port}/releases` },
  })
  let log = ''
  child.stderr.on('data', (chunk) => (log += chunk))
  let endpoint
  for (let i = 0; i < 600 && !endpoint; i++) {
    await pause(100)
    endpoint = /DevTools listening on (ws:\S+)/.exec(log)?.[1]
  }
  assert.ok(endpoint, 'app did not start: ' + log.slice(-800))
  const browser = await chromium.connectOverCDP(endpoint)
  const context = browser.contexts()[0]
  const page = context.pages()[0] || (await context.waitForEvent('page'))
  await page.waitForSelector('body[data-ready=yes]', { timeout: 60000 })
  return { child, call: (op, data) => page.evaluate(([op, data]) => window.sky.call(op, data), [op, data]) }
}

// 0.6.5 must offer the release page and stay open instead of quitting.
install(old)
assert.equal(installed(), '0.6.5')
offered = { version: '0.6.6', file: current }
let run = await launch()
assert.equal((await run.call('setShortcuts', { globalPttEnabled: false, shortcuts: { globalPtt: 'Alt+Shift+V' } })).ok, true)
let state = await run.call('checkUpdate')
console.log('0.6.5 sees', state.phase, state.latestVersion)
assert.equal(state.phase, 'available')
await run.call('applyUpdate')
await pause(5000)
assert.equal(run.child.exitCode, null, '0.6.5 quit after Update')
console.log('0.6.5 stays open and offers the release page')
stop()

// Manual upgrade keeps settings.
install(current)
assert.equal(installed(), '0.6.6')
offered = { version: '0.6.7', file: next }
run = await launch()
assert.equal((await run.call('getShortcuts')).shortcuts.values.globalPtt, 'Alt+Shift+V')
console.log('0.6.6 installed over 0.6.5, settings kept')

// In-app update from the new version.
state = await run.call('checkUpdate')
assert.equal(state.phase, 'ready', state.error)
const exited = once(run.child, 'exit', { signal: AbortSignal.timeout(60000) })
await run.call('applyUpdate').catch((error) => {
  if (!/closed|destroyed/i.test(error.message)) throw error
})
await exited
for (let i = 0; i < 180 && installed() !== '0.6.7'; i++) await pause(1000)
assert.equal(installed(), '0.6.7')
await pause(8000)
assert.ok(Number(ps("@(Get-Process 'Open Skydive' -ErrorAction SilentlyContinue).Count")) > 0, 'app did not restart')
console.log('0.6.6 updated itself to 0.6.7 and restarted')
stop()
process.exit(0)
