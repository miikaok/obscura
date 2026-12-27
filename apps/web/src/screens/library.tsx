import type { Item } from '@obscura/sdk'
import { useQuery } from '@tanstack/react-query'
import {
  ChevronRight,
  CloudUpload,
  ImageOff,
  LockKeyhole,
  Plus,
  Settings2,
  Video,
} from 'lucide-react'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { openLayer } from '../app/layers'
import { expectSystemSheet, lock } from '../app/session'
import { useSession } from '../app/vault-session'
import { Loader } from '../components/loader'
import { Logo } from '../components/logo'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { count, formatDate, formatDuration } from '../lib/format'
import { codeOf, messageFor } from '../lib/messages'
import { useStore } from '../lib/store'
import { ACCEPT } from '../media/describe'
import { TransferTray } from './transfers'

export function Library() {
  const session = useSession()
  const { items, damaged, missing, returned } = useStore(session.library)
  const query = useQuery({
    queryKey: ['library'],
    queryFn: ({ signal }) => session.loadLibrary(signal),
  })
  const local = useStore(session.local)
  const picker = useRef<HTMLInputElement>(null)
  const [refused, setRefused] = useState(0)
  const wrongPins = session.vault.info.failuresBefore
  const unexplained = missing.length + returned.length
  const empty = query.isSuccess && items.length === 0

  return (
    <main className="screen">
      <header className="flex shrink-0 items-end justify-between px-edge pt-[max(var(--clear-top),1rem)] pb-3">
        <div>
          <h1 className="text-[1.75rem] leading-tight font-semibold tracking-tight">Library</h1>
          <p className="tabular text-[0.8125rem] text-faint" aria-live="polite">
            {query.isPending ? 'Decrypting…' : summary(items)}
          </p>
        </div>
        <div className="-mr-2 flex">
          <Button
            variant="quiet"
            size="icon"
            aria-label="Settings"
            onClick={() => openLayer({ type: 'settings' })}
          >
            <Settings2 className="size-5.5" strokeWidth={1.5} />
          </Button>
          <Button variant="quiet" size="icon" aria-label="Lock now" onClick={() => lock('manual')}>
            <LockKeyhole className="size-5.5" strokeWidth={1.5} />
          </Button>
        </div>
      </header>

      {wrongPins > 0 && (
        <p role="status" className="px-edge pb-3 text-[0.9375rem] leading-snug text-danger">
          {wrongPins === 1 ? 'One wrong PIN was' : `${wrongPins} wrong PINs were`} entered since you
          last unlocked.
        </p>
      )}
      {damaged > 0 && (
        <ErrorText className="px-edge pb-3">
          {damaged === 1 ? 'One item is' : `${damaged} items are`} damaged or altered and cannot be
          shown.
        </ErrorText>
      )}
      {unexplained > 0 && (
        // The alert goes around the button: within one, it would take its name away.
        <div role="alert">
          <button
            type="button"
            onClick={() => openLayer({ type: 'changes' })}
            className="flex w-full items-center justify-between gap-3 px-edge pb-3 text-left text-[0.9375rem] leading-snug text-danger active:opacity-70"
          >
            {missing.length > 0
              ? `${missing.length === 1 ? 'One item' : `${missing.length} items`} you did not delete ${missing.length === 1 ? 'is' : 'are'} missing${local ? '' : ' from the storage'}.`
              : `${returned.length === 1 ? 'A deleted item is' : `${returned.length} deleted items are`} back in the storage.`}
            <ChevronRight
              className="size-5 shrink-0 text-faint"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </button>
        </div>
      )}
      {local && !unexplained && <BackupReminder />}
      {refused > 0 && (
        <ErrorText className="px-edge pb-3">
          {refused === 1 ? 'One file was' : `${refused} files were`} skipped. Only photos and videos
          can be imported.
        </ErrorText>
      )}

      {query.isPending ? (
        <div className="grid flex-1 place-items-center pb-24">
          <Loader
            label="Decrypting the library"
            className="size-14 motion-safe:animate-[appear_0.4s_0.25s_ease-out_backwards]"
          />
        </div>
      ) : query.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-5 px-8 text-center">
          <ErrorText>{messageFor(query.error)}</ErrorText>
          <Button size="pill" variant="secondary" onClick={() => query.refetch()}>
            Try again
          </Button>
          {codeOf(query.error) === 'storage_rejected' && (
            <Button
              size="pill"
              variant="quiet"
              onClick={() => openLayer({ type: 'storage-key', first: false })}
            >
              Enter a new storage key
            </Button>
          )}
        </div>
      ) : empty && !missing.length ? (
        <div className="flex flex-1 flex-col items-center justify-center px-10 pb-10 text-center">
          <Logo open={false} className="size-24" />
          <h2 className="mt-7 text-xl font-medium tracking-tight">Nothing in here yet</h2>
          <p className="mt-2 max-w-72 text-[1.0625rem] leading-snug text-muted">
            Import a photo or video. It is encrypted on this device{' '}
            {local ? 'and stays here.' : 'before anything is sent.'}
          </p>
        </div>
      ) : (
        <div className="scroller min-h-0 flex-1">
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(7.25rem,1fr))] gap-0.5 pb-28">
            {items.map((item) => (
              <Tile key={item.fileId} item={item} />
            ))}
          </ul>
        </div>
      )}

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-3 bg-linear-to-t from-room via-room/80 to-transparent px-edge pt-14 pb-[max(calc(var(--inset-bottom)+0.25rem),1rem)]">
        <TransferTray />
        <Button
          size="pill"
          className="pointer-events-auto"
          onClick={() => {
            setRefused(0)
            expectSystemSheet()
            picker.current?.click()
          }}
        >
          <Plus className="-ml-1 size-5" strokeWidth={2} />
          Import
        </Button>
      </div>
      <input
        ref={picker}
        type="file"
        multiple
        accept={ACCEPT}
        className="hidden"
        aria-label="Choose photos and videos"
        tabIndex={-1}
        onChange={({ target }) => {
          setRefused(session.transfers.add(target.files ?? []).length)
          target.value = ''
        }}
      />
    </main>
  )
}

/** Quiet, but always there: without a backup, this device has the only copy. */
function BackupReminder() {
  const { vault } = useSession()
  const { data } = useQuery({
    queryKey: ['vault'],
    queryFn: ({ signal }) => vault.status(signal),
  })
  const left = data?.backup?.left
  if (!left) return null
  return (
    <button
      type="button"
      onClick={() => openLayer({ type: 'backup' })}
      className="flex w-full items-center justify-between gap-3 px-edge pb-3 text-left text-[0.9375rem] leading-snug text-muted active:opacity-70"
    >
      {count(left, 'item')} without a backup
      <ChevronRight className="size-5 shrink-0 text-faint" strokeWidth={1.75} aria-hidden="true" />
    </button>
  )
}

function summary(items: Item[]): string {
  const videos = items.filter((item) => item.mime.startsWith('video/')).length
  const photos = items.length - videos
  const some = (n: number, noun: string) => (n ? [count(n, noun)] : [])
  return [...some(photos, 'photo'), ...some(videos, 'video')].join(', ') || 'Empty'
}

function describeItem({ mime, durationMs, createdMs, name, onlyHere }: Item): string {
  const video = mime.startsWith('video/')
  const kind = video
    ? `Video, ${durationMs ? formatDuration(durationMs) : 'unknown length'}`
    : 'Photo'
  return `${kind}, ${formatDate(createdMs)}, ${name}${onlyHere ? ', not uploaded yet' : ''}`
}

function Tile({ item }: { item: Item }) {
  const session = useSession()
  const tile = useRef<HTMLButtonElement>(null)
  const near = useNear(tile)
  const url = useStore(session.thumbnails).get(item.fileId)
  const thumbnail = useQuery({
    queryKey: ['thumbnail', item.fileId],
    queryFn: ({ signal }) => session.loadThumbnail(item.fileId, signal),
    enabled: near && item.hasThumbnail,
  })
  const video = item.mime.startsWith('video/')
  const Placeholder = video ? Video : ImageOff
  return (
    <li className="aspect-square">
      <button
        ref={tile}
        type="button"
        aria-label={describeItem(item)}
        className="relative block size-full overflow-hidden bg-raised focus-visible:outline-offset-[-2px]"
        onClick={({ currentTarget }) =>
          openLayer({
            type: 'viewer',
            fileId: item.fileId,
            origin: currentTarget.getBoundingClientRect(),
          })
        }
      >
        {url ? (
          <img
            src={url}
            alt=""
            draggable={false}
            className="size-full object-cover motion-safe:animate-[appear_0.25s_ease-out]"
          />
        ) : (
          (!item.hasThumbnail || thumbnail.isError) && (
            <span className="absolute inset-0 grid place-items-center text-faint">
              <Placeholder className="size-6" strokeWidth={1.25} aria-hidden="true" />
            </span>
          )
        )}
        {item.onlyHere && (
          <CloudUpload
            className="absolute bottom-1 left-1.5 size-4 text-light [filter:drop-shadow(0_0_3px_rgb(0_0_0/0.9))]"
            strokeWidth={2}
            aria-hidden="true"
          />
        )}
        {video && item.durationMs > 0 && (
          <span className="tabular absolute right-1.5 bottom-1 text-[0.75rem] font-medium text-light [text-shadow:0_0_4px_rgb(0_0_0/0.9)]">
            {formatDuration(item.durationMs)}
          </span>
        )}
      </button>
    </li>
  )
}

/** True once the element has come close to the visible area. */
function useNear(target: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false)
  useEffect(() => {
    if (!target.current || near) return
    const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), {
      rootMargin: '400px',
    })
    observer.observe(target.current)
    return () => observer.disconnect()
  }, [target, near])
  return near
}
