import { Pause, Play, Repeat, Volume2, VolumeX } from 'lucide-react'
import { motion, useTransform } from 'motion/react'
import { type PointerEvent, type ReactNode, useCallback, useRef } from 'react'
import { Button } from '../components/ui/button'
import { cn } from '../lib/cn'
import { formatDuration } from '../lib/format'
import { useDragTick } from '../lib/haptics'
import { useStore } from '../lib/store'
import type { Playback } from './playback'

interface FilmControlsProps {
  playback: Playback
  /** Fullscreen buttons. */
  children: ReactNode
}

export function FilmControls({ playback, children }: FilmControlsProps) {
  const playing = useStore(playback.playing)
  const looping = useStore(playback.looping)
  const muted = useStore(playback.muted)
  const PlayIcon = playing ? Pause : Play
  const VolumeIcon = muted ? VolumeX : Volume2
  return (
    <>
      <Timeline playback={playback} />
      <div className="mt-1 grid grid-cols-[1fr_auto_1fr] items-center">
        <div className="-ml-2.5 flex">
          <Button
            variant="quiet"
            size="icon"
            aria-label="Loop"
            aria-pressed={looping}
            className={looping ? 'text-accent active:text-accent' : 'text-light/60'}
            onClick={playback.toggleLoop}
          >
            <Repeat className="size-5" strokeWidth={1.75} />
          </Button>
          <Button
            variant="quiet"
            size="icon"
            aria-label={muted ? 'Unmute' : 'Mute'}
            className="text-light"
            onClick={playback.toggleMute}
          >
            <VolumeIcon className="size-5" strokeWidth={1.75} />
          </Button>
        </div>
        <Button
          variant="quiet"
          size="icon"
          aria-label={playing ? 'Pause' : 'Play'}
          className="size-14 text-light"
          onClick={playback.toggle}
        >
          <PlayIcon className="size-7 fill-current" strokeWidth={1} />
        </Button>
        {children}
      </div>
    </>
  )
}

function Timeline({ playback }: { playback: Playback }) {
  const track = useRef<HTMLDivElement>(null)
  const last = useRef<{ x: number; startY: number; mark: string }>(undefined)
  const [surface, tick] = useDragTick()
  // Has to stay the same function: a new one would end the touch in progress.
  const attach = useCallback(
    (element: HTMLDivElement | null) => {
      track.current = element
      return surface(element)
    },
    [surface],
  )
  const second = useStore(playback.second)
  const duration = useStore(playback.duration)
  const active = useStore(playback.scrub) !== null
  const left = useTransform(playback.progress, (value) => `${value * 100}%`)
  const scrubbing = playback.scrubbing(() => track.current?.clientWidth || 1)

  const move = (event: PointerEvent) => {
    if (!last.current) return
    scrubbing.onMove(
      event.clientX - last.current.x,
      Math.max(0, last.current.startY - event.clientY),
    )
    last.current.x = event.clientX
    const mark = playback.scrubMark()
    if (mark !== last.current.mark) tick()
    last.current.mark = mark
  }
  const end = () => {
    if (!last.current) return
    last.current = undefined
    scrubbing.onEnd()
  }
  return (
    <div>
      <div
        ref={attach}
        role="slider"
        tabIndex={0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={Math.floor(duration)}
        aria-valuenow={second}
        aria-valuetext={`${formatDuration(second * 1000)} of ${formatDuration(duration * 1000)}`}
        className="relative h-9 cursor-pointer touch-none"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId)
          last.current = { x: event.clientX, startY: event.clientY, mark: '' }
          scrubbing.onStart()
          last.current.mark = playback.scrubMark()
        }}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onKeyDown={({ key }) => {
          if (key === 'ArrowLeft') playback.seekBy(-5)
          if (key === 'ArrowRight') playback.seekBy(5)
        }}
      >
        <div
          className={cn(
            'absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-full bg-light/25 transition-[height] duration-200',
            active && 'h-2',
          )}
        >
          <motion.div
            className="size-full origin-left bg-light"
            style={{ scaleX: playback.progress }}
          />
        </div>
        <motion.div
          className={cn(
            'absolute top-1/2 -mt-1.5 -ml-1.5 size-3 rounded-full bg-light transition-[scale] duration-200',
            active && 'scale-150',
          )}
          style={{ left }}
        />
      </div>
      <div className="tabular -mt-1 flex justify-between text-[0.75rem] text-light/75">
        <span>{formatDuration(second * 1000)}</span>
        <span>{formatDuration(duration * 1000)}</span>
      </div>
    </div>
  )
}

/** Shown in the middle of the picture while a finger scrubs. */
export function ScrubReadout({ playback }: { playback: Playback }) {
  const speed = useStore(playback.scrub)
  const text = useTransform(playback.progress, (value) => precise(value * playback.duration.get()))
  if (speed === null) return null
  return (
    <div className="pointer-events-none absolute inset-x-0 top-[calc(var(--clear-top)+4.5rem)] flex justify-center">
      <div className="rounded-2xl bg-black/70 px-5 py-2.5 text-center">
        <motion.p className="tabular text-[1.5rem] leading-tight font-medium">{text}</motion.p>
        <p className="tabular text-[0.8125rem] text-light/75">
          {speed > 0.95 ? 'Slide up for finer control' : `${formatSpeed(speed)} speed`}
        </p>
      </div>
    </div>
  )
}

const formatSpeed = (speed: number) => `${Math.max(1, Math.round(speed * 100))}%`

function precise(seconds: number): string {
  const tenths = Math.floor(seconds * 10)
  return `${formatDuration(Math.floor(tenths / 10) * 1000)}.${tenths % 10}`
}
