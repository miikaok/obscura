import type { UnfinishedImport } from '@obscura/sdk'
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
import { count, formatBytes } from '../lib/format'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'
import { ACCEPT } from '../media/describe'

const fraction = (done: number, total: number) => (total ? done / total : 0)

/** Imports that no queue entry covers, because the app was closed or locked. */
function useUnfinished(): UnfinishedImport[] {
  const session = useSession()
  const { unfinished } = useStore(session.library)
  const running = new Set(useStore(session.transfers.list).map((entry) => entry.fileId))
  return unfinished.filter((entry) => !running.has(entry.fileId))
}

function useSummary(): { text: string; value?: number; paused?: boolean } {
  const { transfers } = useSession()
  const list = useStore(transfers.list)
  const finished = useStore(transfers.finishedBytes)
  const unfinished = useUnfinished().length
  const of = (state: Transfer['state']) => list.filter((entry) => entry.state === state).length
  const sum = (pick: (entry: Transfer) => number) =>
    list.reduce((total, entry) => total + pick(entry), finished)

  const failed = of('failed')
  if (failed) return { text: `${count(failed, 'import')} stopped` }
  const sealing = list.filter((entry) => entry.step === 'sealing').length
  const total = sum((entry) => entry.bytes)
  if (sealing) {
    const value = fraction(
      sum((entry) => entry.sealedBytes),
      total,
    )
    return { text: `Encrypting ${count(sealing, 'item')}`, value }
  }
  if (list.length) {
    const value = fraction(
      sum((entry) => entry.uploadedBytes),
      total,
    )
    const paused = of('paused') > 0
    return {
      text: paused ? 'Upload paused' : `Uploading ${count(list.length, 'item')}`,
      value,
      paused,
    }
  }
  return { text: unfinished ? `${count(unfinished, 'import')} to finish` : '' }
}

/** One line above the import button that opens the full list. */
export function TransferTray() {
  const { text, value, paused = false } = useSummary()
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
              {value !== undefined && `${Math.floor(value * 100)}%`}
              <ChevronUp className="size-4" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </span>
          {value !== undefined && (
            <Progress className="mt-2.5" label="Import progress" value={value} paused={paused} />
          )}
        </motion.button>
      )}
    </AnimatePresence>
  )
}

export function TransferList() {
  const { transfers, local } = useSession()
  const list = useStore(transfers.list)
  const onlyLocal = useStore(local)
  const unfinished = useUnfinished()
  if (!list.length && !unfinished.length) {
    return <p className="py-6 text-[1.0625rem] text-muted">Everything is in the vault.</p>
  }
  return (
    <>
      <p className="text-[0.9375rem] leading-snug text-muted">
        {onlyLocal
          ? 'Files are encrypted onto this device. Keep the originals until you have a backup.'
          : 'Files are encrypted on this device, then uploaded. Keep the originals until both are done. If the vault locks, the upload goes on after the next unlock.'}
      </p>
      <ul className="mt-2 divide-y divide-line">
        {list.map((entry) => (
          <Running key={entry.key} entry={entry} />
        ))}
        {unfinished.map((entry) => (
          <Unfinished key={entry.fileId} entry={entry} />
        ))}
      </ul>
    </>
  )
}

function describeState({ step, state, bytes, sealedBytes, uploadedBytes }: Transfer): string {
  const sealing = step === 'sealing'
  if (state === 'paused') return 'Encrypted. The upload is paused.'
  if (state === 'failed') return sealing ? 'Not encrypted' : 'Encrypted, not uploaded'
  if (state === 'waiting') return sealing ? 'Waiting' : 'Encrypted, waiting to upload'
  const done = formatBytes(sealing ? sealedBytes : uploadedBytes)
  return `${sealing ? 'Encrypting' : 'Uploading'}, ${done} of ${formatBytes(bytes)}`
}

function Running({ entry }: { entry: Transfer }) {
  const { transfers } = useSession()
  const { name, step, state, error, bytes } = entry
  return (
    <li className="py-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[1.0625rem]">{name}</p>
          <p className="tabular text-[0.8125rem] text-faint">{describeState(entry)}</p>
        </div>
        {error && error.code !== 'local_copy_damaged' && (
          <Button
            variant="secondary"
            size="icon"
            aria-label={`Continue importing ${name}`}
            onClick={() => transfers.retry(entry.key)}
          >
            <RotateCw className="size-4.5" strokeWidth={1.75} />
          </Button>
        )}
        {step === 'sealing' && (
          <Button
            variant="secondary"
            size="icon"
            aria-label={`Cancel importing ${name}`}
            onClick={() => transfers.cancel(entry.key)}
          >
            <X className="size-4.5" strokeWidth={1.75} />
          </Button>
        )}
      </div>
      <Progress
        className="mt-3"
        label={`Import of ${name}`}
        value={fraction(step === 'sealing' ? entry.sealedBytes : entry.uploadedBytes, bytes)}
        paused={state === 'paused' || state === 'failed'}
      />
      {error && <ErrorText className="mt-2.5">{messageFor(error)}</ErrorText>}
    </li>
  )
}

const explanations: Record<UnfinishedImport['place'], string> = {
  here: 'The vault locked before this was encrypted. Choose the file again.',
  backup: 'The vault locked before this was restored. Restore the backup again.',
  elsewhere: 'Another device is uploading this, or stopped before it was done.',
}

function Unfinished({ entry }: { entry: UnfinishedImport }) {
  const session = useSession()
  const picker = useRef<HTMLInputElement>(null)
  const [failure, setFailure] = useState<string>()
  const here = entry.place === 'here'
  return (
    <li className="py-4">
      <p className="truncate text-[1.0625rem]">{entry.name}</p>
      <p className="tabular mt-0.5 text-[0.9375rem] leading-snug text-muted">
        {explanations[entry.place]}
      </p>
      {failure && <ErrorText className="mt-2">{failure}</ErrorText>}
      <div className="mt-3 flex gap-2">
        {here && (
          <Button
            size="small"
            onClick={() => {
              setFailure(undefined)
              expectSystemSheet()
              picker.current?.click()
            }}
          >
            Choose again
          </Button>
        )}
        {entry.place === 'backup' && (
          <Button size="small" onClick={() => openLayer({ type: 'restore' })}>
            Choose the backup
          </Button>
        )}
        <Button
          variant="danger"
          size="small"
          onClick={() =>
            session.discard(entry.fileId).catch((error: unknown) => setFailure(messageFor(error)))
          }
        >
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
          if (file) session.transfers.replace(entry.fileId, file)
        }}
      />
    </li>
  )
}
