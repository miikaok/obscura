import type { Item } from '@obscura/sdk'
import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useSession } from '../app/vault-session'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { Progress } from '../components/ui/progress'
import { formatBytes } from '../lib/format'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'
import {
  canShare,
  download,
  downloadStream,
  fitsInMemory,
  prepareOriginal,
  share,
  type VerifiedOriginal,
} from '../media/export'

export function ExportOriginal({ item }: { item: Item }) {
  return (
    <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-[0.9375rem]">
        <dt className="text-faint">Name</dt>
        <dd className="truncate text-right">{item.name}</dd>
        <dt className="text-faint">Type</dt>
        <dd className="truncate text-right">{item.mime}</dd>
        {item.width > 0 && (
          <>
            <dt className="text-faint">Dimensions</dt>
            <dd className="tabular text-right">
              {item.width} × {item.height}
            </dd>
          </>
        )}
        <dt className="text-faint">Size</dt>
        <dd className="tabular text-right">{formatBytes(item.size)}</dd>
      </dl>
      <div className="mt-6">
        {fitsInMemory(item) ? <Whole item={item} /> : <Streamed item={item} />}
      </div>
    </>
  )
}

function Whole({ item }: { item: Item }) {
  const session = useSession()
  const { vault } = session
  const [done, setDone] = useState(0)
  const [original, setOriginal] = useState<VerifiedOriginal>()
  const [failure, setFailure] = useState<string>()

  useEffect(() => {
    const abort = new AbortController()
    session.activity
      .during(() => prepareOriginal(vault, item, { signal: abort.signal, onProgress: setDone }))
      .then(setOriginal)
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailure(messageFor(error))
      })
    return () => abort.abort()
  }, [session, vault, item])

  if (failure) return <ErrorText>{failure}</ErrorText>
  if (!original) {
    return (
      <>
        <p className="mb-4 flex items-center gap-3 text-[0.9375rem] text-muted">
          <Loader className="size-7 text-light" />
          Decrypting and checking every byte…
        </p>
        <Progress label="Preparing original" value={done / item.size} />
      </>
    )
  }
  const { file, digest } = original
  const save = () => {
    if (!canShare(file)) return download(vault, file)
    share(file).catch(() => download(vault, file))
  }
  return (
    <>
      <p className="flex items-center gap-2 text-[0.9375rem] text-muted">
        <Check className="size-4.5 text-accent" strokeWidth={2} aria-hidden="true" />
        Identical to the file you imported.
      </p>
      <p className="mt-1 pl-6.5 font-mono text-[0.75rem] break-all text-faint select-text">
        SHA-256 {digest}
      </p>
      <Button className="mt-6" onClick={save}>
        Save original
      </Button>
      <p className="mt-3 text-center text-[0.8125rem] leading-snug text-faint">
        The saved copy is not encrypted.
      </p>
    </>
  )
}

const streamTexts = {
  idle: 'This video is saved to your downloads while it is decrypted. If the check at the end fails, the download fails too.',
  started:
    'Saving to your downloads. Keep Obscura open until it finishes: locking the vault stops it.',
  done: 'Saved. Every byte matches the file you imported.',
}

function Streamed({ item }: { item: Item }) {
  const session = useSession()
  const state = useStore(session.exports).get(item.fileId)?.outcome ?? 'idle'
  const [asking, setAsking] = useState(false)
  const [failure, setFailure] = useState<string>()
  const save = () => {
    setFailure(undefined)
    setAsking(true)
    downloadStream(session, item)
      .catch((error: unknown) => setFailure(messageFor(error)))
      // Long enough that a double tap does not start two. If the browser asks
      // first and the answer is no, the button has to work again.
      .finally(() => setTimeout(() => setAsking(false), 1_500))
  }
  const stopped = state === 'failed' || state === 'cancelled'
  return (
    <>
      {stopped ? (
        <ErrorText>
          The copy is not complete. Delete it from your downloads and try again.
        </ErrorText>
      ) : (
        <p className="text-[0.9375rem] leading-snug text-muted">{streamTexts[state]}</p>
      )}
      {failure && <ErrorText className="mt-3">{failure}</ErrorText>}
      <Button className="mt-6" disabled={asking || state === 'started'} onClick={save}>
        {state === 'started' ? 'Saving…' : 'Save original'}
      </Button>
      <p className="mt-3 text-center text-[0.8125rem] leading-snug text-faint">
        The saved copy is not encrypted.
      </p>
    </>
  )
}
