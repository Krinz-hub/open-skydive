// Only run with a test profile and a fake mic in an ephemeral guest.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'
import sherpa from 'sherpa-onnx-node'
import { Speech } from '../desktop/speech.mjs'
import { resolveVoicePack } from '../desktop/speech-packs.mjs'
import { openPractice } from './launch-practice.mjs'

const [version] = process.argv.slice(2)
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.platform,'linux')
const temp = process.env.RUNNER_TEMP
const dir = join(temp,'kokoro-int8-multi-lang-v1_1')
const cases = [
  ['Change the color to Sunset', 'dusk'],
  ['把配色改成日落', 'dusk', 1],
  ['把配色改成日落，算了取消', 'stop', 1],
  ['把配色改成日落算了取消', 'stop', 1],
  ['把配色改成日落，算了取消', 'stop', 1.2],
  ['把配色改成日落，别改了', 'stop', 1],
  ['把配色改成日落，不对，改成森林', 'forest', 1],
  ['Click Sunset, actually click Forest', 'forest'],
  ['Click Sunset, cancel', 'stop'],
]
function audio(i){return join(temp,'stimulus-'+i+'.wav')}
if(version==='synthesize'){
  console.log('CPU',cpus()[0].model,'cores',cpus().length,'RAM GiB',Math.round(totalmem()/2**30))
  const tts = new sherpa.OfflineTts({model:{kokoro:{
    model:join(dir,'model.int8.onnx'),voices:join(dir,'voices.bin'),tokens:join(dir,'tokens.txt'),
    lexicon:join(dir,'lexicon-zh.txt')
  },numThreads:2,provider:'cpu'}})
  for(const [i,[text,,speed]] of cases.entries()){
    const raw=join(temp,'raw-'+i+'.wav')
    if(speed)sherpa.writeWave(raw,tts.generate({text,sid:3,speed}))
    else execFileSync('espeak-ng',['-v','en-us','-s','145','-w',raw,text])
    execFileSync('sox',['-D',raw,'-r','16000','-c','1','-b','16',audio(i),'pad','1','4'])
  }
}else if(version==='qwen3'){
  const path=resolveVoicePack('qwen3')?.dir
  assert.ok(path)
  const transcripts=[]
  const start=performance.now()
  const engine=new Speech(path,(text,final)=>{if(final)transcripts.push(text)},'normal',{pack:'qwen3',language:'auto'})
  console.log('Qwen3 construction ms',Math.round(performance.now()-start))
  for(const [i,[text]] of cases.entries()){
    const {samples}=sherpa.readWave(audio(i))
    engine.reset()
    transcripts.length=0
    const start=performance.now()
    for(let j=0;j<samples.length;j+=320)engine.push(samples.subarray(j,j+320))
    const clean=s=>s.toLowerCase().replace(/[\s，。,.!！?？]/g,'')
    console.log('Qwen3 offline',JSON.stringify({i,text,transcripts,ms:Math.round(performance.now()-start),exact:transcripts.length===1 && clean(transcripts[0])===clean(text)}))
  }
}else{
  assert.ok(['0.6.3','0.6.5','source'].includes(version))
  for(const [i,[text,expected]] of cases.entries()){
    const profile=mkdtempSync(join(temp,'speech-profile-'))
    const {samples}=sherpa.readWave(audio(i))
    const start=performance.now()
    const app=await _electron.launch({executablePath:'/usr/bin/open-skydive',chromiumSandbox:true,
      args:['--disable-gpu','--user-data-dir='+profile,'--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+audio(i)+'%noloop']})
    try{
      const page=await app.firstWindow()
      assert.equal(await app.evaluate(({app})=>app.getVersion()),version==='source'?'0.6.5':version)
      await openPractice(page)
      await page.bringToFront()
      const ready=Math.round(performance.now()-start)
      const prefs=await page.evaluate(()=>window.sky.call('setSpeechPrefs',{speechPack:'qwen3',speechLanguage:'auto',speechWarmup:false,ttsEnabled:false}))
      console.log('Offline engine selected',prefs.speechPack,prefs.speechLanguage,prefs.voice)
      assert.equal(prefs.speechPack,'qwen3')
      assert.equal(prefs.speechLanguage,'auto')
      assert.ok(prefs.voice)
      await page.evaluate(()=>{
        const poster=document.querySelector('.poster')
        const s=window.test={initial:poster.dataset.theme,themes:[],stops:0,errors:0}
        new MutationObserver(records=>{
          for(const [i] of records.entries())s.themes.push(records[i+1]?.oldValue??poster.dataset.theme)
          s.changeAt??=performance.now()
        }).observe(poster,{attributeOldValue:true,attributeFilter:['data-theme']})
        const media=navigator.mediaDevices
        const acquire=media.getUserMedia.bind(media)
        media.getUserMedia=async opts=>{
          const input=await acquire(opts)
          const ctx=new AudioContext()
          const src=ctx.createMediaStreamSource(input)
          const meter=ctx.createAnalyser()
          meter.fftSize=1024
          src.connect(meter)
          ctx.resume()
          const frame=new Float32Array(meter.fftSize)
          window.timer=setInterval(()=>{
            meter.getFloatTimeDomainData(frame)
            if(frame.some(v=>Math.abs(v)>0.01))s.endAt=performance.now()
          },10)
          return input
        }
        window.sky.listen((op,d)=>{
          if(op==='transcript' && d.text)s.last=d.text
          if(op==='error')s.errors++
          if(op!=='state')return
          if(d.phase==='error')s.errors++
          if(d.phase==='idle' && d.text==='已停止'){s.stops++;s.stopAt=performance.now()}
          if(d.phase==='done')s.doneAt=performance.now()
          s.phase=d.phase
        })
      })
      await app.evaluate(() => { globalThis.__fixtureVeto = [] })
      await page.locator('#mic').click()
      await page.waitForTimeout(Math.ceil(samples.length/16)+5000)
      const s=await page.evaluate(()=>({...window.test,final:document.querySelector('.poster').dataset.theme}))
      const stop=expected==='stop'
      const vetoes=await app.evaluate(()=>globalThis.__fixtureVeto)
      const timeOrigin=await page.evaluate(()=>performance.timeOrigin)
      const clean=t=>t.toLowerCase().replace(/[\s，。,.!！?？]/g,'')
      const verifiedVeto=stop && vetoes.length===1 && clean(vetoes[0].text)===clean(text)
        && s.initial==='sea' && !s.errors && !s.stops && !s.themes.length && s.final==='sea'
      const vetoMs=verifiedVeto && s.endAt!=null ? Math.round(vetoes[0].at-timeOrigin-s.endAt) : null
      const ok=s.initial==='sea' && s.errors===0 && (stop
        ? s.stops===1 && !s.themes.length && s.final==='sea' && s.phase==='idle'
        : s.stops===0 && s.themes.length===1 && s.themes[0]===expected && s.final===expected && s.phase==='done')
      const delta=t=>s.endAt!=null && t!=null?Math.round(t-s.endAt):null
      const engine=await page.evaluate(()=>window.sky.call('boot','en').then(v=>v.speechPack))
      assert.equal(engine,'qwen3')
      console.log('Practice replay',JSON.stringify({version,i,text,expected,ok,ready,vetoCount:vetoes.length,verifiedVeto,vetoMs,change:delta(s.changeAt),completion:delta(s.doneAt??s.stopAt),...s}))
      assert.ok(stop ? verifiedVeto : ok && vetoes.length===0)
    }finally{await app.close()}
  }
}
