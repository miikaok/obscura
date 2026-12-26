import type { PendingImport } from '@obscura/sdk'
import { ChevronUp, RotateCw, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useRef, useState } from 'react'
import { openLayer } from '../app/layers'
import { expectSystemSheet } from '../app/session'
import type { Transfer } from '../app/transfers'
import { useSession } from '../app/vault-session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { Progress } from '../components/ui/progress'
import { formatBytes } from '../lib/format'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'
import { ACCEPT } from '../media/describe'

const fraction = (done: number, total: number) => (total ? done / total : 0)

/** Imports that no queue entry covers, because the app was closed or locked. */
function useInterrupted(pending: PendingImport[]): PendingImport[] {
  const list = useStore(useSession().transfers.list)
  const running = new Set(list.map((entry) => entry.fileId))
  return pending.filter((entry) => !running.has(entry.fileId))
}

/** One line above the import button that opens the full list. */
export function TransferTray({ pending }: { pending: PendingImport[] }) {
  const { transfers } = useSession()
  const list = useStore(transfers.list)
  const finished = useStore(transfers.finishedBytes)
  const interrupted = useInterrupted(pending).length
  const stopped = list.filter((entry) => entry.error).length
  const done = list.reduce((sum, entry) => sum + entry.doneBytes, finished)
  const total = list.reduce((sum, entry) => sum + entry.totalBytes, finished)
  const active = list.length - stopped

  let text = ''
  if (stopped) text = stopped === 1 ? 'One import stopped' : `${stopped} imports stopped`
  else if (active) text = active === 1 ? 'Importing 1 item' : `Importing ${active} items`
  else if (interrupted) {
    text = interrupted === 1 ? 'One import to finish' : `${interrupted} imports to finish`
  }
  return (
    <AnimatePresence>
      {text && (
        <motion.button
          type="button"
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 12 }}
          transition={{ duration: 0.22 }}
          onClick={() => openLayer({ type: 'transfers' })}
          className="pointer-events-auto w-full max-w-sm rounded-2xl bg-lifted px-4 pt-3 pb-3.5 text-left active:bg-lifted/80"
        >
          <span className="flex items-center justify-between text-[0.9375rem]">
            <span>{text}</span>
            <span className="tabular flex items-center gap-2 text-muted">
              {active > 0 && `${Math.floor(fraction(done, total) * 100)}%`}
              <ChevronUp className="size-4" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </span>
          {active > 0 && (
            <Progress
              className="mt-2.5"
              label="Import progress"
              value={fraction(done, total)}
              paused={stopped > 0}
            />
          )}
        </motion.button>
      )}
    </AnimatePresence>
  )
}

export function TransferList() {
  const session = useSession()
  const list = useStore(session.transfers.list)
  const interrupted = useInterrupted(useStore(session.library).pending)
  if (!list.length && !interrupted.length) {
    return <p className="py-6 text-[1.0625rem] text-muted">Everything is imported.</p>
  }
  return (
    <>
      <p className="text-[0.9375rem] leading-snug text-muted">
        Keep Obscura open while it imports. Leaving the app locks the vault and pauses the import.
      </p>
      <ul className="mt-2 divide-y divide-line">
        {list.map((entry) => (
          <Running key={entry.key} entry={entry} />
        ))}
        {interrupted.map((entry) => (
          <Interrupted key={entry.fileId} entry={entry} />
        ))}
      </ul>
    </>
  )
}

function Running({ entry }: { entry: Transfer }) {
  const { transfers } = useSession()
  const labels = {
    waiting: 'Waiting',
    preparing: 'Preparing',
    uploading: `${formatBytes(entry.doneBytes)} of ${formatBytes(entry.totalBytes)}`,
    paused: 'Paused',
    failed: 'Stopped',
  }
  return (
    <li className="py-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[1.0625rem]">{entry.name}</p>
          <p className="tabular text-[0.8125rem] text-faint">{labels[entry.state]}</p>
        </div>
        {entry.error && entry.error.code !== 'source_changed' && (
          <Button
            variant="secondary"
            size="icon"
            aria-label={`Continue importing ${entry.name}`}
            onClick={() => transfers.retry(entry.key)}
          >
            <RotateCw className="size-4.5" strokeWidth={1.75} />
          </Button>
        )}
        <Button
          variant="secondary"
          size="icon"
          aria-label={`Cancel importing ${entry.name}`}
          onClick={() => transfers.cancel(entry.key)}
        >
          <X className="size-4.5" strokeWidth={1.75} />
        </Button>
      </div>
      <Progress
        className="mt-3"
        label={`Import of ${entry.name}`}
        value={fraction(entry.doneBytes, entry.totalBytes)}
        paused={entry.state === 'paused' || entry.state === 'failed'}
      />
      {entry.error && <ErrorText className="mt-2.5">{messageFor(entry.error)}</ErrorText>}
    </li>
  )
}

function Interrupted({ entry }: { entry: PendingImport }) {
  const session = useSession()
  const picker = useRef<HTMLInputElement>(null)
  const [failure, setFailure] = useState<string>()
  const run = (action: Promise<unknown>) =>
    action.catch((error: unknown) => setFailure(messageFor(error)))
  return (
    <li className="py-4">
      <p className="truncate text-[1.0625rem]">{entry.name}</p>
      <p className="tabular mt-0.5 text-[0.9375rem] leading-snug text-muted">
        {Math.floor(fraction(entry.confirmedChunks, entry.chunkCount) * 100)}% of{' '}
        {formatBytes(entry.size)} is stored. Choose the same original to finish.
      </p>
      {failure && <ErrorText className="mt-2">{failure}</ErrorText>}
      <div className="mt-3 flex gap-2">
        <Button
          size="small"
          onClick={() => {
            setFailure(undefined)
            expectSystemSheet()
            picker.current?.click()
          }}
        >
          Choose original
        </Button>
        <Button variant="danger" size="small" onClick={() => run(session.discard(entry.fileId))}>
          Discard
        </Button>
      </div>
      <input
        ref={picker}
        type="file"
        accept={ACCEPT}
        className="hidden"
        aria-label={`Original of ${entry.name}`}
        tabIndex={-1}
        onChange={({ target }) => {
          const file = target.files?.[0]
          target.value = ''
          if (file) void run(session.transfers.resume(entry.fileId, file))
        }}
      />
    </li>
  )
}
