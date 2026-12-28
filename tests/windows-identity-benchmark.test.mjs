import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { Session } from '../src/session.mjs'
import { checkBeforeApproval, checkBeforeInput } from '../desktop/action-policy.mjs'
import { createPlatformIdentityResolver, readProcessStartTime, validatePolicyRule } from '../desktop/app-policy.mjs'

function legacy(pid) {
  return execFileSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    '(Get-Process -Id ' + pid + ' -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()',
  ], { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
}

test('compare Windows creation time checks and queued Esc latency on the same process', {
  skip: process.platform !== 'win32',
}, async t => {
  const raw = { platform: 'win32', executablePath: process.execPath, pid: process.pid, windowId: 12 }
  const rules = [validatePolicyRule({ platform: 'win32', executablePath: process.execPath, mode: 'allow' })]
  const request = { action: { name: 'type', text: 'example' }, channel: 'control' }
  const first = read => {
    const start = performance.now()
    const token = read(process.pid)
    return { token, ms: performance.now() - start }
  }
  const ps = first(legacy)
  const native = first(readProcessStartTime)
  assert.match(ps.token, /^\d+$/)
  assert.equal(native.token, ps.token)
  const summary = values => {
    const times = values.slice().sort((a, b) => a - b)
    return [times[9], times[18], times[19]].map(ms => Number(ms.toFixed(3)))
  }
  async function measure(readStartTime, cold) {
    const resolver = createPlatformIdentityResolver({
      platform: 'win32', probeForeground: () => raw, readStartTime,
    })
    const { ticket } = checkBeforeApproval(rules, request, resolver)
    assert.ok(ticket)
    const checks = [], queuedEsc = []
    for (let i = 0; i < 20; i++) {
      const session = new Session({}, () => {})
      const start = performance.now()
      const esc = new Promise(resolve => setImmediate(() => {
        session.escape()
        resolve(performance.now() - start)
      }))
      const result = checkBeforeInput(rules, ticket, request, resolver)
      checks.push(performance.now() - start)
      assert.equal(result.allowed, true, result.message)
      queuedEsc.push(await esc)
    }
    return { cold_ms: cold.ms, check_ms: summary(checks), queued_esc_ms: summary(queuedEsc) }
  }
  const before = await measure(legacy, ps)
  const after = await measure(readProcessStartTime, native)
  t.diagnostic('WINDOWS_IDENTITY_P50_P95_MAX ' + JSON.stringify({ before, after }))
})
