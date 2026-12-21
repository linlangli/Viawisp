import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { mediaBridge } from './ssh.mjs'

export function chromePath() {
  return [process.env.VIAWISP_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser'].find(p=>p && existsSync(p))
}

// Evaluated in the browser. Treat ad transitions, decoder problems and interrupted
// sessions separately from stalls. Startup is measured from this navigation.
export async function playback(height) {
  const player=document.querySelector('#movie_player')
  const video=player.querySelector('video')
  const ad=()=>player.classList.contains('ad-showing')
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  video.muted=true
  video.play().catch(()=>{})
  while (video.paused || video.readyState<2 || video.currentTime<=0) {
    if (performance.now()>15000 || video.error || ad()) throw Error()
    await wait(100)
  }
  const startup_ms=Math.round(performance.now())
  const valid=()=>!ad() && !video.error && !video.ended && !video.paused && !video.seeking && video.isConnected
  for (let i=0;i<20;i++) {
    if (!valid()) throw Error()
    await wait(500)
  }
  const began=performance.now()
  const first=video.currentTime
  const before=video.getVideoPlaybackQuality()
  let stalls=0, waiting=null, total=0, count=0, good=0, buffer=120000
  const resume=()=>{
    if (waiting!==null) total+=performance.now()-waiting
    waiting=null
  }
  video.addEventListener('waiting',()=>{
    if (waiting===null && !video.seeking) {stalls++;waiting=performance.now()}
  })
  video.addEventListener('playing',resume)
  while (performance.now()-began<45000) {
    if (!valid()) throw Error()
    count++
    if (video.videoHeight>=height) good++
    let ahead=0
    for(let i=0;i<video.buffered.length;i++){
      if (video.buffered.start(i)<=video.currentTime && video.buffered.end(i)>=video.currentTime) {
        ahead=video.buffered.end(i)-video.currentTime
      }
    }
    buffer=Math.min(buffer,Math.round(ahead*1000))
    await wait(500)
  }
  resume()
  const after=video.getVideoPlaybackQuality()
  const frames=after.totalVideoFrames-before.totalVideoFrames
  const dropped=after.droppedVideoFrames-before.droppedVideoFrames
  if (!valid() || frames<=0 || dropped<0 || dropped>frames || count<80) throw Error()
  return {startup_ms,duration_ms:Math.round(performance.now()-began),played_ms:Math.round((video.currentTime-first)*1000),
    quality_pct:Math.floor(100*good/count),stalls,waiting_ms:Math.round(total),buffer_ms:buffer,
    dropped_pct:Math.ceil(10000*dropped/frames)/100}
}

// Per page, count encoded media bytes during the existing trial only. No URLs,
// headers or request identifiers are retained after the browser is closed.
export function mediaMeter(session, now=()=>performance.now()) {
  const pending=new Set()
  let bytes=0
  const start=now()
  const remove=({requestId})=>pending.delete(requestId)
  session.on('Network.requestWillBeSent',remove)
  session.on('Network.responseReceived',({requestId,response})=>{
    remove({requestId})
    if (![200,206].includes(response.status) || !URL.canParse(response.url)) return
    const {hostname,pathname,protocol}=new URL(response.url)
    if (protocol==='https:' && (hostname==='googlevideo.com' || hostname.endsWith('.googlevideo.com')) &&
        pathname==='/videoplayback' && !response.fromDiskCache && !response.fromServiceWorker) pending.add(requestId)
  })
  session.on('Network.loadingFailed',remove)
  session.on('Network.loadingFinished',remove)
  session.on('Network.dataReceived',({requestId,encodedDataLength:n})=>{
    if (pending.has(requestId) && Number.isSafeInteger(n) && n>0) bytes+=n
  })
  return ()=>{
    const kbps=Math.round(8*bytes/(now()-start))
    return kbps>0 && kbps<=10_000_000 ? {media_kbps:kbps} : {}
  }
}

async function watch(proxy,ids,height,verify,signal,mediaRates) {
  const {chromium}=await import('playwright-core')
  const browser=await chromium.launch({executablePath:chromePath(),proxy:{server:proxy},timeout:8000,
    chromiumSandbox:true,args:['--disable-quic','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling']})
  const close=()=>browser.close().catch(()=>{})
  const timeout=AbortSignal.timeout(85000)
  const abort=signal ? AbortSignal.any([signal,timeout]) : timeout
  abort.addEventListener('abort',close,{once:true})
  const stopper=new AbortController()
  try {
    abort.throwIfAborted()
    const pages=await Promise.all(ids.map(async id=>{
      const page=await browser.newPage({viewport:{width:height===2160?3840:1920,height}})
      let rate=()=>({})
      if (mediaRates) {
        const session=await page.context().newCDPSession(page)
        await session.send('Network.enable')
        rate=mediaMeter(session)
      }
      await page.goto('https://www.youtube.com/watch?v='+id+'&autoplay=1&mute=1',{waitUntil:'commit',timeout:12000})
      await page.waitForSelector('#movie_player video',{timeout:12000})
      if (new URL(page.url()).hostname!=='www.youtube.com') throw Error()
      return {page,rate}
    }))
    // Fail the entire batch on a missing chain, game activity or changed context.
    const guard=async()=>{
      while(!stopper.signal.aborted){
        await sleep(12000,undefined,{signal:stopper.signal})
        await verify()
      }
    }
    return await Promise.race([Promise.all(pages.map(async ({page,rate})=>({
      ...await page.evaluate(playback,height),...rate()
    }))),guard()])
  } finally {
    stopper.abort()
    abort.removeEventListener('abort',close)
    await close()
  }
}

// Reserve the whole remaining allowance before opening a socket. If the process
// dies, no second process can silently spend the same local day's allowance.
export async function measureVideos({home,ssh,plan,ids,invoke,notify,signal,mediaRates=false,bridge=mediaBridge,play=watch}) {
  const dir=join(home,'.config','viawisp','openclash')
  const file=join(dir,'playback-budget')
  const day=Math.floor(Date.now()/86400000)
  const cap=1024**3
  const lock=file+'.lock'
  mkdirSync(dir,{mode:0o700,recursive:true})
  try {mkdirSync(lock,{mode:0o700})} catch {throw Error('budget_locked')}
  try {
    const last=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{}
    const budget={remaining:last.day===day?last.remaining:cap}
    if (!Number.isSafeInteger(budget.remaining) || budget.remaining<=0 || budget.remaining>cap) throw Error('budget')
    const commit=remaining=>{
      const temp=join(lock,'amount')
      writeFileSync(temp,JSON.stringify({day,remaining}),{mode:0o600})
      renameSync(temp,file)
    }
    commit(0)
    const initial=budget.remaining
    const samples=[]
    try {
      for(const [index,node] of plan.nodes.entries()){
        await notify('正在实播节点 #'+node+'，核验媒体出口和游戏锁…')
        const verify=async()=>{
          const check=await invoke('witness',{node})
          if(check.status!=='verified') throw Error('unverified_media')
        }
        const video=await bridge(ssh,index,budget,signal,proxy=>play(proxy,ids,plan.height,verify,signal,mediaRates))
        samples.push({node,video})
      }
      const result=await invoke('record',{samples})
      return {...result,download_bytes:initial-budget.remaining}
    } finally {commit(Math.max(0,budget.remaining))}
  } finally {rmSync(lock,{recursive:true,force:true})}
}
