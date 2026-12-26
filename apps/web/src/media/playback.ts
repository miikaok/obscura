// State of one playing film, kept outside React so that a moving playhead
// never renders anything.
import { type MotionValue, motionValue } from 'motion/react'
import { Store } from '../lib/store'
import type { Scrubbing } from './zoomable'

/** Finger height, in pixels, at which scrubbing runs at half speed. */
const HALF_SPEED_RISE = 80

/** The higher the finger, the finer the movement. */
export const scrubSpeed = (rise: number): number => 1 / (1 + (rise / HALF_SPEED_RISE) ** 1.5)

export class Playback {
  /** Playhead, 0 to 1. */
  readonly progress: MotionValue<number> = motionValue(0)
  readonly playing = new Store(false)
  readonly ready = new Store(false)
  readonly looping = new Store(true)
  readonly muted = new Store(false)
  /** Whole seconds, for text and assistive technology. */
  readonly second = new Store(0)
  readonly duration = new Store(0)
  /** Speed while a finger is scrubbing. */
  readonly scrub = new Store<number | null>(null)

  #video: HTMLVideoElement | undefined
  #frame = 0
  #time = 0
  #resume = false
  #seeking = false
  #wanted: number | undefined

  /** Connects the element. The returned function releases its stream at once. */
  attach = (video: HTMLVideoElement): (() => void) => {
    this.#video = video
    const stop = new AbortController()
    const on = (type: string, run: () => void) =>
      video.addEventListener(type, run, { signal: stop.signal })
    on('loadeddata', () => this.ready.set(true))
    on('durationchange', () =>
      this.duration.set(Number.isFinite(video.duration) ? video.duration : 0),
    )
    on('play', () => this.playing.set(true))
    on('pause', () => this.playing.set(false))
    on('volumechange', () => this.muted.set(video.muted))
    on('seeked', () => {
      this.#seeking = false
      this.#seekToWanted()
    })
    const follow = () => {
      if (this.scrub.get() === null && !this.#seeking) this.#show(video.currentTime)
      this.#frame = requestAnimationFrame(follow)
    }
    follow()
    return () => {
      stop.abort()
      cancelAnimationFrame(this.#frame)
      video.pause()
      // Without this, WebKit goes on loading until the element is collected.
      video.removeAttribute('src')
      video.load()
      this.#video = undefined
    }
  }

  toggle = (): void => {
    if (this.#video?.paused) void this.#video.play().catch(() => {})
    else this.#video?.pause()
  }

  toggleLoop = (): void => this.looping.set((looping) => !looping)

  toggleMute = (): void => {
    if (this.#video) this.#video.muted = !this.#video.muted
  }

  seekBy = (seconds: number): void => {
    this.#show(this.#clamp(this.#time + seconds))
    this.#seek(this.#time)
  }

  /** `width` is the distance that stands for the whole film. */
  readonly scrubbing = (width: () => number): Scrubbing => ({
    onStart: () => {
      const video = this.#video
      if (!video) return
      this.#resume = !video.paused
      video.pause()
      this.scrub.set(1)
    },
    onMove: (dx, rise) => {
      if (this.scrub.get() === null) return
      const speed = scrubSpeed(rise)
      this.scrub.set(speed)
      this.#show(this.#clamp(this.#time + (dx / width()) * this.duration.get() * speed))
      this.#seek(this.#time)
    },
    onEnd: () => {
      if (this.scrub.get() === null) return
      this.scrub.set(null)
      this.#seek(this.#time)
      if (this.#resume) void this.#video?.play().catch(() => {})
    },
  })

  /** Changes where a scrubbing finger should feel something: either end of the
   * film, and the border between normal and fine movement. */
  scrubMark = (): string => {
    const atEnd = this.#time <= 0 || this.#time >= this.#clamp(Number.POSITIVE_INFINITY)
    return `${atEnd} ${(this.scrub.get() ?? 1) < 0.5}`
  }

  // The very end would count as finished and jump back to the start.
  #clamp = (time: number) => Math.min(Math.max(0, this.duration.get() - 0.05), Math.max(0, time))

  #show(time: number): void {
    this.#time = time
    this.progress.set(this.duration.get() ? time / this.duration.get() : 0)
    this.second.set(Math.floor(time))
  }

  /** One seek at a time, always to the newest position. */
  #seek(time: number): void {
    this.#wanted = time
    if (!this.#seeking) this.#seekToWanted()
  }

  #seekToWanted(): void {
    if (this.#wanted === undefined || !this.#video) return
    this.#seeking = true
    this.#video.currentTime = this.#wanted
    this.#wanted = undefined
  }
}
