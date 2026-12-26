// Assembles the synthetic test media. See tools/fixtures/build.mjs.
import expected from './synthetic.json'

export { expected }
export type FilmVariant = (typeof expected.film.variants)[number]

export const PHOTO_NAME = 'Obscura test photo.jpg'
export const filmName = (variant: FilmVariant) =>
  `Obscura test film ${Math.round(variant.size / 1e6)} MB.mp4`

async function load(name: string): Promise<Blob> {
  const response = await fetch(`/synthetic/${name}`)
  if (!response.ok) throw new Error('fixture')
  return response.blob()
}

export async function loadPhoto(): Promise<File> {
  return new File([await load('photo.jpg')], PHOTO_NAME, { type: 'image/jpeg', lastModified: 0 })
}

/** The body is referenced many times, so a long film costs no extra memory. */
export async function loadFilm({ loops, size, ...variant }: FilmVariant): Promise<File> {
  const [head, body, tail] = await Promise.all([
    load(`film-${loops}.head.bin`),
    load('film-body.bin'),
    load(`film-${loops}.tail.bin`),
  ])
  const parts = [head, ...Array.from({ length: loops }, () => body), tail]
  const name = filmName({ loops, size, ...variant })
  return new File(parts, name, { type: 'video/mp4', lastModified: 0 })
}

/** Reads the frame number that is drawn into every frame, or null if illegible. */
export function readFrameNumber(video: HTMLVideoElement): number | null {
  const { width, height } = expected.film
  const cell = width / 40
  const canvas = document.createElement('canvas')
  canvas.width = cell * 18
  canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return null
  const scale = video.videoWidth / width
  const [left, top] = [width / 2 - 9 * cell, height - 1.5 * cell]
  context.drawImage(
    video,
    left * scale,
    top * scale,
    canvas.width * scale,
    1,
    0,
    0,
    canvas.width,
    canvas.height,
  )
  const { data } = context.getImageData(0, 0, canvas.width, 1)
  const bits = Array.from({ length: 18 }, (_, at) => (data[(at + 0.5) * cell * 4] ?? 0) > 127)
  if (!bits[0] || bits[1]) return null
  return bits.slice(2).reduce((number, bit) => number * 2 + (bit ? 1 : 0), 0)
}
