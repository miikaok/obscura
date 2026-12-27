import type { Item } from '@obscura/sdk'
import { LockKeyhole, Maximize, Minimize, Share, Trash2, X } from 'lucide-react'
import { motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { closeLayer, layers, openLayer, pinned } from '../app/layers'
import { useSession } from '../app/vault-session'
import { HoldToUnlock } from '../components/hold-to-unlock'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { Progress } from '../components/ui/progress'
import { cn } from '../lib/cn'
import { formatDate } from '../lib/format'
import { tapTick } from '../lib/haptics'
import { messageFor } from '../lib/messages'
import { opening } from '../lib/motion'
import { useStore } from '../lib/store'
import { FilmControls, ScrubReadout } from '../media/film-controls'
import { Playback } from '../media/playback'
import { Zoomable } from '../media/zoomable'

/** Controls leave by themselves in fullscreen and over a running film. */
const CONTROLS_MS = 3_500

type Mode = 'normal' | 'full' | 'locked'

interface ViewerProps {
  item: Item
  origin: DOMRect | undefined
}

export function Viewer({ item, origin }: ViewerProps) {
  const [mode, changeMode] = useViewerMode()
  const video = item.mime.startsWith('video/')
  const playback = useMemo(() => (video ? new Playback() : undefined), [video])
  const { visible, toggle, hold } = useControls(mode, playback)
  const pull = useMotionValue(0)
  const shade = useTransform(pull, [-300, 0, 300], [0.3, 1, 0.3])
  const reduced = useReducedMotion()
  const [open, setOpen] = useState(false)
  const scrubbing = useMemo(() => playback?.scrubbing(() => innerWidth), [playback])

  const from =
    origin && !reduced
      ? {
          opacity: 0,
          scale: 0.35,
          x: origin.x + origin.width / 2 - innerWidth / 2,
          y: origin.y + origin.height / 2 - innerHeight / 2,
        }
      : { opacity: 0 }
  return (
    <motion.div
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      data-mode={mode}
      className="fixed inset-0 z-30"
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
    >
      <motion.div
        className="absolute inset-0"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.25 }}
      >
        <motion.div className="size-full bg-black" style={{ opacity: shade }} />
      </motion.div>
      <motion.div
        className="absolute inset-0"
        initial={from}
        animate={{ opacity: 1, scale: 1, x: 0, y: 0 }}
        exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
        transition={opening}
        onAnimationComplete={() => setOpen(true)}
      >
        <Zoomable
          aspect={item.width && item.height ? item.width / item.height : undefined}
          pull={pull}
          onTap={toggle}
          onDismiss={() => (mode === 'full' ? changeMode('normal') : closeLayer())}
          locked={mode === 'locked'}
          scrubbing={scrubbing}
        >
          {playback ? <Film item={item} playback={playback} /> : <Photo item={item} open={open} />}
        </Zoomable>
      </motion.div>
      {playback && <ScrubReadout playback={playback} />}

      <Bar edge="top" visible={visible && mode === 'normal'}>
        <Button
          variant="quiet"
          size="icon"
          aria-label="Close"
          className="text-light"
          onClick={() => closeLayer()}
        >
          <X className="size-6" strokeWidth={1.5} />
        </Button>
        <div className="min-w-0 flex-1 text-center">
          <p className="truncate text-[0.9375rem] font-medium">{item.name}</p>
          <p className="tabular text-[0.75rem] text-light/70">{formatDate(item.createdMs)}</p>
        </div>
        <Button
          variant="quiet"
          size="icon"
          aria-label="Save original"
          className="text-light"
          onClick={() => openLayer({ type: 'export', fileId: item.fileId })}
        >
          <Share className="size-5.5" strokeWidth={1.5} />
        </Button>
        <Button
          variant="quiet"
          size="icon"
          aria-label="Delete"
          className="-ml-2 text-light"
          onClick={() => openLayer({ type: 'delete', fileId: item.fileId })}
        >
          <Trash2 className="size-5.5" strokeWidth={1.5} />
        </Button>
      </Bar>

      <Bar edge="bottom" visible={visible}>
        {mode === 'locked' ? (
          <div className="flex flex-1 justify-center">
            <HoldToUnlock onUnlock={() => changeMode('full')} onHold={hold} />
          </div>
        ) : (
          <div className="mx-auto max-w-2xl flex-1 px-2">
            {playback ? (
              <FilmControls playback={playback}>
                <ModeButtons mode={mode} onChange={changeMode} />
              </FilmControls>
            ) : (
              <ModeButtons mode={mode} onChange={changeMode} />
            )}
          </div>
        )}
      </Bar>
    </motion.div>
  )
}

/**
 * Normal, fullscreen, or fullscreen where the picture stays exactly as it is,
 * zoom included, until the moon is held.
 * Locking the vault still ends all of them.
 */
function useViewerMode(): [Mode, (mode: Mode) => void] {
  const [mode, setMode] = useState<Mode>('normal')
  const change = useCallback((next: Mode) => {
    setMode(next)
    pinned.set(next === 'locked')
    // iPhones offer this only for native video, so there the app itself fills
    // the screen. Elsewhere the browser's own bars disappear as well.
    if (next === 'full' && document.fullscreenEnabled && !document.fullscreenElement) {
      document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {})
    }
    if (next === 'normal' && document.fullscreenElement) document.exitFullscreen().catch(() => {})
  }, [])

  useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement)
        setMode((current) => (current === 'full' ? 'normal' : current))
    }
    const onKey = ({ key }: KeyboardEvent) => {
      if (key !== 'Escape' || layers.get().at(-1)?.type !== 'viewer') return
      if (mode === 'normal') closeLayer()
      if (mode === 'full') change('normal')
    }
    document.addEventListener('fullscreenchange', onChange)
    addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      removeEventListener('keydown', onKey)
    }
  }, [mode, change])
  useEffect(
    () => () => {
      pinned.set(false)
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    },
    [],
  )
  return [mode, change]
}

/** Shows the controls on a tap and hides them again after a while. */
function useControls(mode: Mode, playback: Playback | undefined) {
  const [visible, setVisible] = useState(true)
  const timer = useRef(0)
  const wait = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      // A film that stands still keeps its controls, so that it can go on.
      const still = playback && !playback.playing.get()
      const scrubbing = playback?.scrub.get() != null
      if (scrubbing || (still && mode !== 'locked')) wait()
      else setVisible(false)
    }, CONTROLS_MS)
  }, [mode, playback])

  const leaves = mode !== 'normal' || playback !== undefined
  useEffect(() => {
    setVisible(true)
    if (!leaves) return
    wait()
    addEventListener('pointerup', wait)
    return () => {
      clearTimeout(timer.current)
      removeEventListener('pointerup', wait)
    }
  }, [leaves, wait])

  return {
    visible,
    toggle: () => setVisible((shown) => !shown),
    hold: (holding: boolean) => (holding ? clearTimeout(timer.current) : wait()),
  }
}

interface BarProps {
  edge: 'top' | 'bottom'
  visible: boolean
  children: ReactNode
}

function Bar({ edge, visible, children }: BarProps) {
  return (
    <div
      inert={!visible}
      className={cn(
        'pointer-events-none absolute inset-x-0 flex items-center gap-2 pr-[calc(var(--inset-right)+16px)] pl-[calc(var(--inset-left)+16px)] transition-opacity duration-200 *:pointer-events-auto',
        edge === 'top'
          ? 'top-0 bg-linear-to-b from-black/75 to-transparent pt-[max(var(--clear-top),0.25rem)] pb-8'
          : 'bottom-0 bg-linear-to-t from-black/75 to-transparent pt-12 pb-[max(calc(var(--inset-bottom)+0.25rem),0.75rem)]',
        !visible && 'opacity-0 *:pointer-events-none',
      )}
    >
      {children}
    </div>
  )
}

function ModeButtons({ mode, onChange }: { mode: Mode; onChange: (mode: Mode) => void }) {
  const full = mode === 'full'
  const Icon = full ? Minimize : Maximize
  return (
    <div className="-mr-2.5 flex justify-end">
      {full && (
        <Button
          variant="quiet"
          size="icon"
          aria-label="Lock the screen"
          className="relative text-light"
          ref={tapTick}
          // The button disappears, and has to outlive the tap for its tick.
          onClick={() => setTimeout(() => onChange('locked'))}
        >
          <LockKeyhole className="size-5" strokeWidth={1.75} />
        </Button>
      )}
      <Button
        variant="quiet"
        size="icon"
        aria-label={full ? 'Leave fullscreen' : 'Fullscreen'}
        className="text-light"
        onClick={() => onChange(full ? 'normal' : 'full')}
      >
        <Icon className="size-5" strokeWidth={1.75} />
      </Button>
    </div>
  )
}

/** `open`: the viewer has stopped growing, so there is time for the full picture. */
function Photo({ item, open }: { item: Item; open: boolean }) {
  const session = useSession()
  const thumbnail = useStore(session.thumbnails).get(item.fileId)
  const [url, setUrl] = useState<string>()
  const [loaded, setLoaded] = useState(false)
  const [covered, setCovered] = useState(false)
  const [done, setDone] = useState(0)
  const [failure, setFailure] = useState<string>()

  useEffect(() => {
    const abort = new AbortController()
    let created: string | undefined
    session.vault
      .read(item.fileId, { signal: abort.signal, onProgress: setDone })
      .then(({ blob }) => {
        if (abort.signal.aborted) return
        created = session.vault.createUrl(blob)
        setUrl(created)
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailure(messageFor(error))
      })
    return () => {
      abort.abort()
      if (created) session.vault.revokeUrl(created)
    }
  }, [item.fileId, session])

  const picture = 'pointer-events-none absolute inset-0 size-full object-contain'
  return (
    <>
      {thumbnail && !covered && (
        <img src={thumbnail} alt="" draggable={false} className={picture} />
      )}
      {url && !failure && (open || !thumbnail) && (
        <img
          src={url}
          alt={item.name}
          draggable={false}
          className={cn(picture, 'transition-opacity duration-150', !loaded && 'opacity-0')}
          // Unpacked in the background first. Showing it would otherwise do that at once.
          onLoad={({ currentTarget }) =>
            currentTarget
              .decode()
              .catch(() => {})
              .then(() => setLoaded(true))
          }
          onTransitionEnd={() => setCovered(true)}
          onError={() => setFailure(unsupported)}
        />
      )}
      {!url && !failure && item.size > 0 && (
        <div className="absolute inset-x-[34%] bottom-[calc(var(--inset-bottom)+2rem)] flex flex-col items-center gap-4 motion-safe:animate-[appear_0.3s_0.3s_ease-out_backwards]">
          <Loader className="size-9" />
          <Progress label="Decrypting" value={done / item.size} className="w-full" />
        </div>
      )}
      {failure && <Failure text={failure} />}
    </>
  )
}

const unsupported =
  'This browser cannot show this format. The original is safe: save it to open it.'

interface FilmProps {
  item: Item
  playback: Playback
}

function Film({ item, playback }: FilmProps) {
  const session = useSession()
  const element = useRef<HTMLVideoElement>(null)
  const looping = useStore(playback.looping)
  const ready = useStore(playback.ready)
  const [failure, setFailure] = useState<string>()

  useEffect(() => {
    const video = element.current
    if (!video) return
    const detach = playback.attach(video)
    let open = true
    let stream: string | undefined
    session.vault
      .openStream(item.fileId, 'play')
      .then((url) => {
        stream = url
        if (!open) return session.vault.closeStream(url)
        video.src = url
        // With sound this needs a recent tap. If it is refused, Play is there.
        return video.play().catch(() => {})
      })
      .catch((error: unknown) => open && setFailure(messageFor(error)))
    return () => {
      open = false
      detach()
      if (stream) session.vault.closeStream(stream).catch(() => {})
    }
  }, [item.fileId, playback, session])

  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: private recordings have no caption track. */}
      <video
        ref={element}
        loop={looping}
        playsInline
        preload="auto"
        disableRemotePlayback
        disablePictureInPicture
        aria-label={item.name}
        className={cn('pointer-events-none size-full object-contain', failure && 'hidden')}
        onError={({ currentTarget }) => {
          // Locking and closing detach the source, which is not a failure.
          if (currentTarget.getAttribute('src')) setFailure(unsupported)
        }}
      />
      {!ready && !failure && (
        <div className="absolute inset-0 grid place-items-center">
          <Loader label="Decrypting" className="size-14" />
        </div>
      )}
      {failure && <Failure text={failure} />}
    </>
  )
}

function Failure({ text }: { text: string }) {
  return (
    <div className="absolute inset-0 grid place-items-center px-10">
      <p role="alert" className="max-w-72 text-center text-[1.0625rem] leading-snug text-muted">
        {text}
      </p>
    </div>
  )
}
