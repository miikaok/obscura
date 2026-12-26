// Builds every synthetic media fixture. Needs Docker for ffmpeg.
//
// The test film has to be large, but a static asset may not exceed 25 MiB. So
// the film is one 12 second loop, and a long version is that loop repeated:
// `head + body × loops + tail`. The browser assembles it from a Blob that
// refers to the same body many times, which costs no memory. The expected
// SHA-256 of each length is computed here, outside the app.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const renderer = join(root, 'target/release/fixtures')
const site = join(root, 'apps/web/public/synthetic')
const brand = join(root, 'apps/web/public/brand')
const photos = join(root, 'tests/fixtures')
const temp = mkdtempSync(join(tmpdir(), 'obscura-fixtures-'))
const film = { width: 1280, height: 720, fps: 30, seconds: 12 }
const IMAGE = 'mwader/static-ffmpeg:8.0'
const user = `${process.getuid()}:${process.getgid()}`
const docker = ['run', '--rm', '-i', '--network=none', '-u', user, '-v', `${temp}:/work`, IMAGE]
const ffmpeg = (...args) =>
  execFileSync('docker', [...docker, '-v', 'error', '-y', ...args], { stdio: 'inherit' })

/** Pipes a renderer run into ffmpeg. */
function encode(render, args) {
  return new Promise((resolve, reject) => {
    const source = spawn(renderer, render, { stdio: ['ignore', 'pipe', 'inherit'] })
    const sink = spawn('docker', [...docker, '-v', 'error', '-y', ...args], {
      stdio: [source.stdout, 'inherit', 'inherit'],
    })
    sink.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg: ${code}`))))
  })
}

mkdirSync(site, { recursive: true })
mkdirSync(photos, { recursive: true })

const scenes = ['room', 'stairs', 'dunes', 'arches', 'stones', 'sea']
for (const scene of scenes) {
  const [width, height] = scene === 'arches' || scene === 'stones' ? [1512, 2016] : [2016, 1512]
  await encode(
    ['photo', scene, width, height],
    ['-f', 'pgm_pipe', '-i', '-', '-q:v', '3', `/work/${scene}.jpg`],
  )
  writeFileSync(join(photos, `${scene}.jpg`), readFileSync(join(temp, `${scene}.jpg`)))
}
await encode(
  ['photo', 'room', '4032', '3024'],
  ['-f', 'pgm_pipe', '-i', '-', '-q:v', '2', '/work/photo.jpg'],
)
await encode(
  ['photo', 'welcome', '1290', '2796'],
  ['-f', 'pgm_pipe', '-i', '-', '-q:v', '4', '/work/welcome.jpg'],
)
mkdirSync(brand, { recursive: true })
writeFileSync(join(brand, 'welcome.jpg'), readFileSync(join(temp, 'welcome.jpg')))
const photo = readFileSync(join(temp, 'photo.jpg'))
writeFileSync(join(site, 'photo.jpg'), photo)

const raw = ['-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${film.width}x${film.height}`]
await encode(
  ['film', film.width, film.height, film.fps, film.seconds].map(String),
  // Constant bitrate with filler, because this fixture has to be big.
  [
    ...raw,
    '-r',
    `${film.fps}`,
    '-i',
    '-',
    '-c:v',
    'libx264',
    '-profile:v',
    'high',
    '-pix_fmt',
    'yuv420p',
    '-g',
    `${film.fps}`,
    '-bf',
    '0',
    '-b:v',
    '12M',
    '-minrate',
    '12M',
    '-maxrate',
    '12M',
    '-bufsize',
    '6M',
    '-x264-params',
    'nal-hrd=cbr:scenecut=0',
    '-video_track_timescale',
    '30000',
    '-fflags',
    '+bitexact',
    '-flags:v',
    '+bitexact',
    '/work/loop.mp4',
  ],
)
// A short clip in the format an iPhone records by default: 10-bit HEVC in a
// QuickTime container with the index at the end.
ffmpeg(
  '-i',
  '/work/loop.mp4',
  '-t',
  '6',
  '-c:v',
  'libx265',
  '-pix_fmt',
  'yuv420p10le',
  '-tag:v',
  'hvc1',
  '-b:v',
  '3M',
  '-x265-params',
  'log-level=error',
  '-f',
  'mov',
  '/work/hevc.mov',
)
writeFileSync(join(site, 'hevc.mov'), readFileSync(join(temp, 'hevc.mov')))

const boxes = (file) => {
  const found = {}
  for (let at = 0; at < file.length; ) {
    const size = file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    const header = size === 1 ? 16 : 8
    const length = size === 1 ? Number(file.readBigUInt64BE(at + 8)) : size
    found[type] = { start: at + header, end: at + length }
    at += length
  }
  return found
}
const loop = readFileSync(join(temp, 'loop.mp4'))
const { mdat } = boxes(loop)
const body = loop.subarray(mdat.start, mdat.end)
writeFileSync(join(site, 'film-body.bin'), body)

const variants = []
for (const loops of [4, 14, 56]) {
  ffmpeg(
    '-stream_loop',
    `${loops - 1}`,
    '-i',
    '/work/loop.mp4',
    '-c',
    'copy',
    '-video_track_timescale',
    '30000',
    '-fflags',
    '+bitexact',
    '/work/long.mp4',
  )
  const long = readFileSync(join(temp, 'long.mp4'))
  const layout = boxes(long)
  const head = long.subarray(0, layout.mdat.start)
  const tail = long.subarray(layout.mdat.end)
  const assembled = createHash('sha256').update(head)
  for (let i = 0; i < loops; i++) assembled.update(body)
  const sha256 = assembled.update(tail).digest('hex')
  if (sha256 !== createHash('sha256').update(long).digest('hex')) {
    throw new Error(`The film with ${loops} loops is not head + body × ${loops} + tail`)
  }
  writeFileSync(join(site, `film-${loops}.head.bin`), head)
  writeFileSync(join(site, `film-${loops}.tail.bin`), tail)
  variants.push({ loops, size: long.length, sha256 })
}
rmSync(temp, { recursive: true })
writeFileSync(
  join(root, 'apps/web/src/acceptance/synthetic.json'),
  `${JSON.stringify(
    {
      photo: { size: photo.length, sha256: createHash('sha256').update(photo).digest('hex') },
      film: { ...film, framesPerLoop: film.fps * film.seconds, variants },
    },
    null,
    2,
  )}\n`,
)
console.log(variants)
