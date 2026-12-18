import { execFile } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'

const bytes = 2 * 1024 * 1024
async function download(proxy) {
  let output
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/curl', [
      '-q', '--silent', '--fail', '--noproxy', '', '--proxy', proxy, '--max-time', '15',
      '--max-filesize', String(bytes), '--output', '/dev/null',
      '--write-out', '%{http_code} %{size_download} %{time_starttransfer} %{time_total}',
      'https://speed.cloudflare.com/__down?bytes=' + bytes
    ], { env: { ...process.env, LC_NUMERIC: 'C' } })
    output = stdout
  } catch (error) {
    if (error.code !== 28) return { error: 'download_failed', curl_code: error.code }
    output = error.stdout
  }
  const [status, size, first, total] = output.split(' ').map(Number)
  if (status !== 200 || !(size >= 65536 && size <= bytes) || !(total > first)) {
    return { error: total >= 15 ? 'download_timeout' : 'invalid_download', http_status: status, bytes: size }
  }
  return { bytes: size, complete: size === bytes, first_byte_ms: Math.round(first * 1000),
    total_ms: Math.round(total * 1000), mbps: Number((size * 8 / (total - first) / 1e6).toFixed(2)) }
}

// Run inside the watch page. Ignore pre-roll and refuse to count an ad as the sample.
async function observePlayback(duration) {
  const player = document.querySelector('#movie_player')
  const video = player.querySelector('video')
  const ad = () => player.classList.contains('ad-showing')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  video.muted = true
  video.play().catch(() => {})
  const deadline = performance.now() + 12000
  while (video.paused || video.currentTime <= 0 || video.readyState < 2 || ad()) {
    if (performance.now() >= deadline || video.error) {
      return { error: ad() ? 'advertisement' : 'playback_unavailable' }
    }
    await wait(100)
  }
  const start = performance.now()
  const initial = video.currentTime
  const before = video.getVideoPlaybackQuality()
  let waiting = null
  let stalls = 0
  let bufferedMs = 0
  let minBuffer = Infinity
  const endWait = () => {
    if (waiting === null) return
    bufferedMs += performance.now() - waiting
    waiting = null
  }
  video.addEventListener('waiting', () => {
    if (waiting === null && !video.seeking) {
      waiting = performance.now()
      stalls++
    }
  })
  video.addEventListener('playing', endWait)
  while (performance.now() - start < duration) {
    if (ad() || video.error || video.ended || video.paused || video.seeking || !video.isConnected) {
      return { error: ad() ? 'advertisement' : 'playback_interrupted' }
    }
    const ranges = video.buffered
    let ahead = 0
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= video.currentTime && video.currentTime <= ranges.end(i)) {
        ahead = ranges.end(i) - video.currentTime
      }
    }
    minBuffer = Math.min(minBuffer, ahead)
    await wait(200)
  }
  endWait()
  const elapsed = performance.now() - start
  const after = video.getVideoPlaybackQuality()
  const frames = after.totalVideoFrames - before.totalVideoFrames
  const dropped = after.droppedVideoFrames - before.droppedVideoFrames
  if (ad() || frames < 0 || dropped < 0 || video.currentTime < initial) return { error: 'sample_changed' }
  return {
    startup_ms: Math.round(start), sample_ms: Math.round(elapsed),
    played_ms: Math.round((video.currentTime - initial) * 1000),
    resolution: video.videoWidth + 'x' + video.videoHeight,
    stalls, buffering_ms: Math.round(bufferedMs), buffering_percent: Number((bufferedMs * 100 / elapsed).toFixed(2)),
    min_buffer_ms: Math.round(minBuffer * 1000), frames, dropped_frames: dropped,
    dropped_percent: frames ? Number((dropped * 100 / frames).toFixed(2)) : null
  }
}

async function youtube(proxy, video) {
  const executablePath = [process.env.VIAWISP_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(path => path && existsSync(path))
  if (!executablePath) return { error: 'chrome_missing' }
  let browser
  let timer
  try {
    browser = await chromium.launch({ executablePath, proxy: { server: proxy }, timeout: 8000,
      chromiumSandbox: true, args: ['--disable-quic', '--autoplay-policy=no-user-gesture-required'] })
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    const watch = async () => {
      await page.goto('https://www.youtube.com/watch?v=' + video + '&autoplay=1&mute=1',
        { waitUntil: 'commit', timeout: 12000 })
      if (new URL(page.url()).hostname !== 'www.youtube.com') return { error: 'youtube_redirect' }
      await page.waitForSelector('#movie_player video', { timeout: 12000 })
      return page.evaluate(observePlayback, 15000)
    }
    return await Promise.race([watch(), new Promise(resolve => {
      timer = setTimeout(() => resolve({ error: 'playback_timeout' }), 40000)
    })])
  } catch (error) {
    const reason = error.message.match(/net::(ERR_[A-Z_]+)/)?.[1]
    return { error: browser ? 'youtube_unavailable' : 'chrome_launch_failed', reason: reason || error.name }
  } finally {
    clearTimeout(timer)
    await browser?.close().catch(() => {})
  }
}

const { port, mode, video } = JSON.parse(readFileSync(0, 'utf8'))
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(1)
const proxy = 'http://127.0.0.1:' + port
const result = {}
if (mode === 'download' || mode === 'both') result.download = await download(proxy)
if (mode === 'youtube' || mode === 'both') {
  const id = video ?? 'aqz-KE-bpKQ'
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) process.exit(1)
  result.youtube = { video: id, ...await youtube(proxy, id) }
}
console.log(JSON.stringify(result))
