// Disposable hosted VMs only. No publishing, credentials, microphone or model.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { _electron, chromium } from 'playwright-core'
import { openPractice } from './launch-practice.mjs'

const { platform } = process
const win = platform === 'win32'
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit', timeout: 180000 })
const temp = mkdtempSync(join(tmpdir(), 'upgrade-'))
const profile = join(temp, 'profile')

// In a disposable Windows guest use the real updater after the old app closes.
// Retain the child exit status, which is unavailable to the exiting app.
async function checkCurrentHelper(execPath){
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
  assert.equal(process.platform,'win32')
  const {createUpdater}=await import('../desktop/updater.mjs')
  const sha='f7e62d4bdbe3251323bd184fa784a5b6920e1af91a9afb38a780d279016ec138'
  const file=join(profile,'updates','Open-Skydive-0.6.5-windows-x64.exe')
  assert.ok(previousPid>0)
  let exit,child
  const updater=createUpdater({directory:profile,execPath,pid:previousPid,currentVersion:'0.6.3',isPackaged:true,
    spawnImpl(cmd,args,opts){
      assert.equal(cmd,'powershell.exe')
      assert.equal(args[9],file)
      assert.equal(args[10],sha)
      assert.equal(args[11],execPath)
      // Run a harmless file-write probe using the same startup modes.
      const probe=join(profile,'startup.ps1')
      const marker=join(profile,'marker.txt')
      writeFileSync(probe,'param([string]$File)\r\n[IO.File]::WriteAllText($File,"ok")\r\n')
      let working
      for(const [label,detach,hide,pipe,style] of [
        ['original',true,true,false,true],['no-style',true,true,false,false],
        ['capture',true,true,true,true],['attached',false,true,false,true],
        ['default-window',true,false,false,false],['attached-pipe',false,true,true,false]
      ]){
        const path=marker+label
        const a=[...args.slice(0,4),...(style?args.slice(4,6):[]),'-File',probe,path]
        const options={detached:detach,windowsHide:hide,stdio:pipe?['ignore','pipe','pipe']:'ignore'}
        const probeRun=spawnSync(cmd,a,{...options,timeout:15000})
        const status=probeRun.status
        const match=existsSync(path) && readFileSync(path,'utf8')==='ok'
        console.log('Helper probe',label,status,match)
        if(status===0 && match && !working && detach && hide)working={label,style,options}
      }
      console.log('Helper file bytes',readFileSync(args[7]).length)
      const actualArgs=working?.style===false ? [...args.slice(0,4),...args.slice(6)] : args
      console.log('Observed mode',working?.label??'diagnostic capture')
      child=spawn(cmd,actualArgs,working?.options??{...opts,stdio:['ignore','pipe','pipe']})
      if(child.stdout)child.stdout.resume()
      if(child.stderr)child.stderr.on('data',b=>console.log('Helper stderr type',String(b).match(/(CommandNotFoundException|UnauthorizedAccessException|ParserError|SecurityError|ParameterBindingException|Hash mismatch|FileNotFoundException|InvalidOperation)/)?.[0]||'other'))
      exit=once(child,'exit',{signal:AbortSignal.timeout(110000)})
      return child
    }
  })
  const state=await updater.check()
  console.log('Source updater',state.phase,state.latestVersion)
  assert.equal(state.phase,'ready')
  assert.equal(state.latestVersion,'0.6.5')
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),sha)
  const res=await updater.apply()
  assert.equal(res.action,'restarting')
  child.ref()
  const [code,signal]=await exit
  console.log('Windows helper exit',code,signal,'file consumed',!existsSync(file))
  await pause(5000)
  const remaining=readdirSync(join(profile,'updates')).filter(name=>name.startsWith('apply-win-'))
  console.log('Remaining helpers',remaining.length)
  run('pwsh','-NoProfile','-Command',
    '$v=(Get-ItemProperty -LiteralPath HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OpenSkydive).DisplayVersion; Write-Output "Installed registry version $v"')
  assert.equal(code,0)
  assert.equal(signal,null)
  assert.ok(!existsSync(file))
  assert.equal(remaining.length,0)
}
let previousPid

async function check(executablePath, version, create) {
  const standalone=win && create && process.env.TEST_IN_APP==='1'
  if(standalone)assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
  const child = standalone ? null : await _electron.launch({
    executablePath,
    ...(process.env.WAYLAND_DISPLAY==='wayland-test' ? {env:{...process.env,DISPLAY:''}} : {}),
    chromiumSandbox: true,
    args: ['--user-data-dir=' + profile, '--use-fake-device-for-media-stream', '--disable-gpu',
      '--disable-dev-shm-usage', ...(process.env.WAYLAND_DISPLAY==='wayland-test' ? ['--ozone-platform=wayland'] : []), ...(process.argv[2] === 'local' ? ['.'] : []), ...(platform === 'darwin' ? ['--use-mock-keychain'] : [])],
    timeout: 60000,
  })
  const childProcess=standalone ? spawn(executablePath,[
    '--user-data-dir='+profile, '--use-fake-device-for-media-stream', '--disable-gpu',
    '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'
  ],{stdio:['ignore','ignore','pipe']}) : child.process()
  try {
    let page
    if(standalone){
      const portFile=join(profile,'DevToolsActivePort')
      let endpoint, partial=''
      childProcess.stderr.on('data',chunk=>{
        if(endpoint)return
        partial=(partial+chunk).slice(-4096)
        const found=partial.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)(\/devtools\/browser\/[a-z0-9-]+)\s/i)
        if(found)endpoint=found.slice(1)
      })
      for(let i=0;i<300 && !endpoint && !existsSync(portFile);i++)await pause(100)
      if(!endpoint)await pause(200)
      const [port,socket]=endpoint || readFileSync(portFile,'utf8').trim().split(/\r?\n/)
      assert.match(port,/^\d+$/)
      assert.match(socket,/^\/devtools\/browser\/[a-z0-9-]+$/i)
      const browser=await chromium.connectOverCDP('ws://127.0.0.1:'+port+socket,{timeout:25000})
      const ctx=browser.contexts()[0]
      page=ctx.pages()[0] || await ctx.waitForEvent('page',{timeout:25000})
      await page.waitForSelector('body[data-ready=yes]',{timeout:25000})
    }else page=await child.firstWindow()
    page.setDefaultTimeout(25000)
    const actual = standalone
      ? await page.evaluate(()=>window.sky.call('boot','en').then(x=>x.updater.currentVersion))
      : await child.evaluate(({ app }) => app.getVersion())
    console.log('Running', actual, platform, process.arch)
    if(process.env.WAYLAND_DISPLAY==='wayland-test'){
      const wayland=await child.evaluate(({app})=>[process.env.DISPLAY||'',process.env.WAYLAND_DISPLAY,app.commandLine.getSwitchValue('ozone-platform')])
      assert.deepEqual(wayland,['','wayland-test','wayland'])
      console.log('No X display, Wayland client',wayland)
    }
    assert.equal(actual, version)
    await openPractice(page)
    await page.bringToFront()
    const call = (op,data) => page.evaluate(([op,data]) => window.sky.call(op,data), [op,data])
    const submit = async text => {
      await page.locator('#prompt').fill(text)
      await page.locator('#prompt').press('Enter')
    }
    const done = title => page.waitForFunction(title => document.querySelector('#title').value === title &&
      document.querySelector('#feedback').dataset.phase === 'done', title)
    const voice = (await call('boot', 'en')).voice
    console.log('Speech pack ready:', Boolean(voice))
    if (create) {
      assert.equal((await call('setShortcuts', {globalPttEnabled: false, shortcuts:{globalPtt:'Alt+Shift+V'}})).ok,true)
      await submit('把标题改成 Blue Horizon')
      await done('Blue Horizon')
      const draft = await call('workflowLastDraft')
      assert.equal(draft.workflow.scope, 'canvas')
      await call('workflowSave', {...draft.workflow, name:'Poster title'})
    }
    assert.equal((await call('getShortcuts')).shortcuts.values.globalPtt,'Alt+Shift+V')
    assert.ok((await call('workflowList')).some(w=>w.name==='Poster title'))
    await submit('run workflow Poster title')
    await page.locator('#wfParamFields input').fill(create ? 'Old Forest' : 'Green Valley')
    await page.locator('#wfParamSubmit').click()
    await done(create ? 'Old Forest' : 'Green Valley')
    console.log(version, 'shortcut + workflow + offline replay passed', create ? 'before upgrade' : 'after upgrade')
    if (win && create) previousPid=childProcess.pid
    if (!create) assert.ok(voice)
    if (process.env.TEST_RELEASE_UPDATE==='1') {
      assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
      const state=await call('checkUpdate')
      console.log('Updater result',version,state.phase,state.latestVersion,state.canInstallInPlace)
      assert.equal(state.latestVersion,'0.6.5')
      if(!create)assert.equal(state.phase,'up-to-date')
      else if(platform==='linux'){
        assert.equal(state.canInstallInPlace,false)
        assert.equal(state.phase,'available')
      }else if(win || state.canInstallInPlace){
        assert.equal(state.phase,'ready')
        assert.equal(state.canInstallInPlace,true)
        const suffix=win?'windows-x64.exe':'mac-arm64.dmg'
        const file=join(profile,'updates','Open-Skydive-0.6.5-'+suffix)
        const digest=createHash('sha256').update(readFileSync(file)).digest('hex')
        assert.equal(digest,win?'f7e62d4bdbe3251323bd184fa784a5b6920e1af91a9afb38a780d279016ec138':'028bc8cf33f6ce4b15a272e755c5dceec27b09a21dc778d339bdad8ae2b58937')
        console.log('Updater staged release digest matches pinned asset',digest)
        if(win){
          process.env.SAMPLE_EXE=file
          run('pwsh','-NoProfile','-Command','(Get-AuthenticodeSignature -LiteralPath $env:SAMPLE_EXE).Status.ToString()')
        }else{
          run('codesign','--verify','--strict',file)
          run('xcrun','stapler','validate',file)
        }
      }else assert.equal(state.phase,'available')
      if(create)assert.equal(new URL(state.releaseUrl).pathname,'/Valen-Team/open-skydive/releases/tag/v0.6.5')
      if(win && create && process.env.TEST_IN_APP==='1'){
        assert.equal(version,'0.6.3')
        const staged=join(profile,'updates','Open-Skydive-0.6.5-windows-x64.exe')
        run('powershell.exe','-NoProfile','-NonInteractive','-Command',
          'Write-Output "Helper SHA-256 support"; (Get-FileHash -LiteralPath $env:SAMPLE_EXE -Algorithm SHA256).Hash')
        const ended=once(childProcess,'exit',{signal:AbortSignal.timeout(30000)})
        await call('applyUpdate').catch(error=>{
          // The app exits synchronously with its restart request.
          if(!/closed|destroyed/i.test(error.message))throw error
        })
        const [code,signal]=await ended
        console.log('Old process exit',code,signal)
        assert.equal(signal,null)
        assert.equal(code,0)
        for(let i=0;i<100 && existsSync(staged);i++)await pause(1000)
        await pause(6000)
        const remaining=readdirSync(join(profile,'updates')).filter(name=>name.startsWith('apply-win-'))
        console.log('Remaining PowerShell helpers',remaining.length)
        process.env.OBSERVED_APP=executablePath
        run('pwsh','-NoProfile','-Command',
          '$v=(Get-ItemProperty -LiteralPath HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OpenSkydive).DisplayVersion; Write-Output "Installed registry version $v"; ' +
          '$started=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $env:OBSERVED_APP -and $_.CommandLine -notmatch "--type=" }); ' +
          'Write-Output "Running main processes for the installed binary before relaunch check: $($started.Count)"')
        assert.ok(!existsSync(staged),'installer was not consumed by the updater')
        console.log('Old process exited cleanly and the updater consumed the staged file')
      }
    }
  } finally {
    if(childProcess.exitCode===null && childProcess.signalCode===null){
      if(standalone)childProcess.kill()
      else await child.close()
    }
  }
}

function fetchFile(name, version, digest) {
  const path = join(temp, name)
  run(win ? 'curl.exe':'curl', '-fsSL', '--retry','3', '-o', path,
    'https://github.com/Valen-Team/open-skydive/releases/download/v' + version + '/' + name)
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
  assert.equal(hash, digest)
  console.log(name, hash)
  return path
}

if (process.argv[2] === 'local') {
  // Exercise the same profile round trip on the local source build.
  const { default: electron } = await import('electron')
  for (const create of [true,false]) await check(electron, JSON.parse(readFileSync('package.json')).version, create)
} else {
  assert.equal(process.env.GITHUB_ACTIONS,'true')
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
  if (platform === 'linux' && !process.env.DISPLAY) {
    run('xvfb-run','-a',process.execPath,process.argv[1])
    process.exit()
  }
  for (const version of ['0.6.3','0.6.5']) {
    const old = version === '0.6.3'
    if (platform === 'linux') {
      const deb = fetchFile('open-skydive_' + version + '_amd64.deb', version,
        old ? '1aac680a07b2b83e687999a01931aa07292e4a97f0837b2aaf50b105fa8afa06' : 'a8cb7e51f8df404b0c0251b12515500d367e3fa704279fd593aae444c82284cf')
      run('sudo','apt-get','install','-y',deb)
      run('dpkg-query','-W','open-skydive')
      await check('/usr/bin/open-skydive',version,old)
      if(process.env.COMPARE_SPEECH==='1')execFileSync(process.execPath,['tools/compare-voices.mjs',version],{stdio:'inherit',timeout:260000})
    } else if (win) {
      if(!old && process.env.TEST_SOURCE_HELPER==='1') {
        const exe=join(process.env.LOCALAPPDATA,'Programs','Open Skydive','Open Skydive.exe')
        await checkCurrentHelper(exe)
        await check(exe,version,false)
        continue
      }
      if(!old && process.env.TEST_IN_APP==='1'){
        assert.equal(process.env.TEST_RELEASE_UPDATE,'1')
        await check(join(process.env.LOCALAPPDATA,'Programs','Open Skydive','Open Skydive.exe'),version,false)
        continue
      }
      const exe = fetchFile('Open-Skydive-' + version + '-windows-x64.exe', version,
        old ? 'eeaefd1c69b26cc6eba53aecf47bbdfcbd7b2071c17f8a0f6f1569bae338d924' : 'f7e62d4bdbe3251323bd184fa784a5b6920e1af91a9afb38a780d279016ec138')
      process.env.SAMPLE_EXE = exe
      run('pwsh','-NoProfile','-Command','(Get-AuthenticodeSignature -LiteralPath $env:SAMPLE_EXE).Status.ToString()')
      run(exe,'/S')
      await check(join(process.env.LOCALAPPDATA,'Programs','Open Skydive','Open Skydive.exe'),version,old)
    } else {
      assert.equal(process.arch,'arm64')
      const pkg = fetchFile('Open-Skydive-' + version + '-mac-arm64.pkg',version,
        old ? '274e9ed7fed75cf2dedd3ed4e4240868ddd29c961d4c4179de9e6c128fdef556' : '919163f162ef9987dad2498a958eec2df6e5ddf2dd8b9689b6b657c2a47920fd')
      if (old) {
        // The pinned 0.6.3 baseline predates Developer ID. Only its checksum and upgrade are under test.
        console.log('0.6.3 unsigned upgrade baseline (digest matched)')
      } else {
        run('pkgutil','--check-signature',pkg)
        run('xcrun','stapler','validate',pkg)
        run('spctl','--assess','--type','install','--verbose=2',pkg)
      }
      run('sudo','installer','-pkg',pkg,'-target','/')
      const app = '/Applications/Open Skydive.app'
      if (!old) {
        run('codesign','--verify','--deep','--strict',app)
        run('spctl','--assess','--type','execute','--verbose=2',app)
      }
      await check(join(app,'Contents/MacOS/Electron'),version,old)
      if (!old) {
        const dmg = fetchFile('Open-Skydive-0.6.5-mac-arm64.dmg',version,'028bc8cf33f6ce4b15a272e755c5dceec27b09a21dc778d339bdad8ae2b58937')
        run('codesign','--verify','--strict',dmg)
        run('xcrun','stapler','validate',dmg)
        run('spctl','--assess','--type','open','--context','context:primary-signature','--verbose=2',dmg)
        const mount = join(temp,'image')
        run('hdiutil','attach','-readonly','-nobrowse','-mountpoint',mount,dmg)
        const copy = join(temp,'Open Skydive.app')
        try { run('ditto',join(mount,'Open Skydive.app'),copy) } finally { run('hdiutil','detach',mount) }
        run('codesign','--verify','--strict','--deep',copy)
        run('spctl','--assess','--type','execute',copy)
        await check(join(copy,'Contents/MacOS/Electron'),version,false)
      }
    }
  }
}
