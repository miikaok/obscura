// Reads dimensions and renders a thumbnail on the device, before encryption.
import type { MediaDetails, Vault } from '@obscura/sdk'

const SHORT_SIDE = 420
const MAX_LONG_SIDE = 900
/** For the first try and the second. A video that opens at all does so well within the first. */
const VIDEO_TIMEOUTS_MS = [4_000, 8_000]
const DECODE = 'decode'
const STALLED = 'stalled'

const byExtension: Record<string, string> = {
  heic: 'image/heic',
  heif: 'image/heif',
  dng: 'image/x-adobe-dng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
}

/**
 * iOS converts HEIC photos to JPEG unless the page says that it takes HEIC, so
 * the formats are listed as well as the wildcards.
 */
export const ACCEPT = [
  'image/*',
  'video/*',
  ...new Set(Object.values(byExtension)),
  '.heic',
  '.heif',
  '.dng',
  '.mov',
].join(',')

/** The media type of a photo or video, or undefined for anything else. */
export function mediaType(file: File): string | undefined {
  const type = file.type || byExtension[file.name.split('.').at(-1)?.toLowerCase() ?? '']
  return type && /^(image|video)\/[\w.+-]+$/.test(type) ? type : undefined
}

export async function describeMedia(file: File, vault: Vault): Promise<MediaDetails> {
  const none: MediaDetails = { width: 0, height: 0, durationMs: 0 }
  try {
    return mediaType(file)?.startsWith('video/')
      ? await describeVideo(file, vault)
      : await describeImage(file)
  } catch {
    // Not every browser decodes every format. The original is stored regardless.
    return none
  }
}

async function describeImage(file: File): Promise<MediaDetails> {
  const bitmap = await createImageBitmap(file)
  try {
    const { width, height } = bitmap
    const thumbnail = await render(bitmap, width, height)
    return { width, height, durationMs: 0, ...(thumbnail ? { thumbnail } : {}) }
  } finally {
    bitmap.close()
  }
}

/**
 * WebKit now and then fails to open a video that it opens a moment later, most
 * of all when several start together. On a busy device it can also stall for good.
 */
async function describeVideo(file: File, vault: Vault): Promise<MediaDetails> {
  let [failures, stalls] = [0, 0]
  for (;;) {
    try {
      return await openVideo(file, vault, VIDEO_TIMEOUTS_MS[stalls] as number)
    } catch (error) {
      if (vault.signal.aborted) throw error
      const { message } = error as Error
      if (message === DECODE && ++failures < 4) continue
      if (message === STALLED && ++stalls < VIDEO_TIMEOUTS_MS.length) continue
      throw error
    }
  }
}

async function openVideo(file: File, vault: Vault, timeoutMs: number): Promise<MediaDetails> {
  const url = vault.createUrl(file)
  const video = document.createElement('video')
  // WebKit draws nothing from a video outside the document. The page covers
  // this one completely, and it leaves with the vault.
  video.className = 'pointer-events-none fixed top-0 left-0 -z-10 size-px opacity-0'
  video.setAttribute('aria-hidden', 'true')
  video.tabIndex = -1
  const discard = () => {
    video.remove()
    video.removeAttribute('src')
    video.load()
  }
  vault.signal.addEventListener('abort', discard, { once: true })
  try {
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.src = url
    document.body.append(video)
    // iOS loads no frames until playback is requested. Muted video may start.
    const loaded = once(video, 'loadeddata', vault.signal, timeoutMs)
    void video.play().catch(() => {})
    await loaded
    video.pause()
    const { videoWidth: width, videoHeight: height } = video
    const durationMs = Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0
    const sought = once(video, 'seeked', vault.signal, timeoutMs)
    video.currentTime = Math.min(1, video.duration / 10 || 0)
    await sought
    const thumbnail = await renderFrame(video, vault.signal)
    return { width, height, durationMs, ...(thumbnail ? { thumbnail } : {}) }
  } finally {
    vault.signal.removeEventListener('abort', discard)
    discard()
    vault.revokeUrl(url)
  }
}

function once(
  target: HTMLVideoElement,
  type: string,
  locked: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.any([locked, AbortSignal.timeout(timeoutMs)])
    if (signal.aborted) return reject(new Error(STALLED))
    target.addEventListener(type, () => resolve(), { once: true, signal })
    target.addEventListener('error', () => reject(new Error(DECODE)), { once: true, signal })
    signal.addEventListener('abort', () => reject(new Error(STALLED)), { once: true })
  })
}

/** `seeked` can come before the frame may be drawn, so a few tries are allowed. */
async function renderFrame(
  video: HTMLVideoElement,
  locked: AbortSignal,
): Promise<ArrayBuffer | undefined> {
  for (let attempt = 0; attempt < 20 && !locked.aborted; attempt++) {
    const thumbnail = await render(video, video.videoWidth, video.videoHeight)
    if (thumbnail) return thumbnail
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return undefined
}

async function render(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<ArrayBuffer | undefined> {
  if (!width || !height) return undefined
  const scale = Math.min(
    1,
    SHORT_SIDE / Math.min(width, height),
    MAX_LONG_SIDE / Math.max(width, height),
  )
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  context?.drawImage(source, 0, 0, canvas.width, canvas.height)
  // A video frame that was not ready leaves the canvas transparent, which JPEG
  // would turn into a black picture. No thumbnail is better than that one.
  const middle = context?.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data
  if (source instanceof HTMLVideoElement && !middle?.[3]) return undefined
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.78),
  )
  // Shrinking the canvas releases its memory at once on iOS.
  canvas.width = canvas.height = 0
  return blob?.arrayBuffer()
}
