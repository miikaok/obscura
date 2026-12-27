// Backups of a vault that is kept on this device. A browser is never told
// whether a file was saved, so a backup counts once the saved file was checked.
import type { BackupCheck, BackupPlan, RestoreResult } from '@obscura/sdk'
import { useQuery } from '@tanstack/react-query'
import { Check } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { expectSystemSheet } from '../app/session'
import { useSession } from '../app/vault-session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { Progress } from '../components/ui/progress'
import { count, formatBytes, formatDate } from '../lib/format'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'
import { canShare, download, downloadUrl, MAX_FILE_OBJECT_BYTES, share } from '../media/export'
import { BackupPicker } from './place'

interface Options {
  signal: AbortSignal
  onProgress: (share: number) => void
}

/** Runs one long operation at a time. Closing the sheet ends it. */
function useTask() {
  const { activity, refresh } = useSession()
  const ended = useRef<AbortController>(undefined)
  const [running, setRunning] = useState<{ label: string; share: number }>()
  const [failure, setFailure] = useState<string>()
  useEffect(() => {
    const abort = new AbortController()
    ended.current = abort
    return () => abort.abort()
  }, [])

  const run = (label: string, work: (options: Options) => Promise<void>) => {
    const { signal } = ended.current as AbortController
    setFailure(undefined)
    setRunning({ label, share: 0 })
    activity
      .during(() => work({ signal, onProgress: (share) => setRunning({ label, share }) }))
      .catch((error: unknown) => {
        if (signal.aborted) return
        setFailure(messageFor(error))
        // Another window may have changed where the vault is.
        void refresh()
      })
      .finally(() => {
        if (!signal.aborted) setRunning(undefined)
      })
  }
  return { running, failure, run }
}

function Running({ label, share }: { label: string; share: number }) {
  return (
    <>
      <p className="mb-4 text-[0.9375rem] text-muted">{label}. Keep this open until it is done.</p>
      <Progress label={label} value={share} />
    </>
  )
}

const Text = ({ children }: { children: ReactNode }) => (
  <p className="text-[0.9375rem] leading-snug text-muted">{children}</p>
)

type Plan = BackupPlan & {
  /** The only file, if it is small enough to hand it over as a whole. */
  whole?: File
}

export function BackUp() {
  const session = useSession()
  const { vault, queries } = session
  const status = useQuery({
    queryKey: ['vault'],
    queryFn: ({ signal }) => vault.status(signal),
  })
  const items = useStore(session.library).items.length
  const { running, failure, run } = useTask()
  const [plan, setPlan] = useState<Plan>()
  const [checked, setChecked] = useState<BackupCheck>()
  const picker = useRef<HTMLInputElement>(null)

  const prepare = (everything: boolean) =>
    run('Preparing the backup', async (options) => {
      setChecked(undefined)
      const next: Plan = await vault.planBackup(everything, options)
      const [only] = next.files
      if (only && next.files.length === 1 && only.bytes <= MAX_FILE_OBJECT_BYTES) {
        const blob = await vault.readBackupFile(only.name, options.signal)
        next.whole = new File([blob], only.name, { type: blob.type })
      }
      setPlan(next)
    })
  const check = (files: File[]) =>
    run('Checking the backup', async (options) => {
      setChecked(await vault.checkBackup(files, options))
      await queries.invalidateQueries({ queryKey: ['vault'] })
    })

  const input = <BackupPicker picker={picker} onChoose={check} />
  const checkButton = (variant: 'primary' | 'secondary') => (
    <Button
      variant={variant}
      onClick={() => {
        expectSystemSheet()
        picker.current?.click()
      }}
    >
      Check a saved backup
    </Button>
  )
  if (running) return <Running {...running} />
  const damagedHere = plan && plan.damaged.length > 0 && (
    <ErrorText>
      Damaged on this device, and not in this backup: {plan.damaged.join(', ')}. Restore these from
      an older backup, or import the originals again.
    </ErrorText>
  )
  if (checked && !problemWith(checked)) {
    const { confirmed, missing } = checked
    return (
      <>
        <p className="flex items-center gap-2 text-[1.0625rem]" role="status">
          <Check className="size-4.5 text-accent" strokeWidth={2} aria-hidden="true" />
          Everything is backed up.
        </p>
        <div className="mt-3">
          <Text>
            The files you chose hold {count(confirmed, 'item')}, each identical to the one in the
            vault.{' '}
            {missing > 0 &&
              `The other ${missing === 1 ? 'one is' : `${missing} are`} in files you checked earlier, so keep those too. `}
            Keep the files somewhere other than this device, and the recovery phrase apart from
            them.
          </Text>
        </div>
        {damagedHere && <div className="mt-4">{damagedHere}</div>}
        {input}
      </>
    )
  }
  if (plan) {
    return (
      <div className="flex flex-col gap-5">
        {damagedHere}
        {plan.files.length > 0 && <Save plan={plan} />}
        {checked && <ErrorText>{problemWith(checked)}</ErrorText>}
        {failure && <ErrorText>{failure}</ErrorText>}
        {plan.files.length > 0 && (
          <>
            <Text>
              Then choose what you saved, from where you saved it. Obscura cannot see whether it
              arrived, and only counts a backup that it has checked.
            </Text>
            {checkButton('secondary')}
          </>
        )}
        {input}
      </div>
    )
  }
  const { left = 0, lastMs = null } = status.data?.backup ?? {}
  return (
    <div className="flex flex-col gap-5">
      <Text>
        A backup is a file with everything still encrypted. Only your 24 recovery words open it, so
        it is safe to keep on a computer, on a drive or in a cloud.
      </Text>
      <p className="text-[0.9375rem] leading-snug">
        {lastMs === null
          ? 'There is no checked backup yet.'
          : `${left ? `${count(left, 'item')} without a backup.` : 'Everything is backed up.'} Last check ${formatDate(lastMs)}.`}
      </p>
      {checked && <ErrorText>{problemWith(checked)}</ErrorText>}
      {failure && <ErrorText>{failure}</ErrorText>}
      <div className="flex flex-col gap-2">
        {left > 0 && left < items && (
          <Button onClick={() => prepare(false)}>Back up {count(left, 'new item')}</Button>
        )}
        <Button
          variant={left > 0 && left < items ? 'secondary' : 'primary'}
          disabled={!items}
          onClick={() => prepare(true)}
        >
          Back up everything
        </Button>
        {checkButton('secondary')}
      </div>
      {left > 0 && left < items && (
        <Text>
          A backup of new items completes your earlier ones. Keep those, and choose all of them when
          you restore.
        </Text>
      )}
      {input}
    </div>
  )
}

/** Why the user cannot rely on these files, or nothing if they can. */
function problemWith(checked: BackupCheck): string | undefined {
  const { confirmed, damaged, gone, cutOff, left } = checked
  const problems = []
  if (cutOff) problems.push('A file you chose ends too early.')
  if (damaged) problems.push(`${count(damaged, 'item')} in the files you chose cannot be restored.`)
  if (!confirmed && !damaged && !gone) problems.push('There is nothing in these files.')
  if (problems.length) {
    return `${problems.join(' ')} Do not rely on these files: copy them again, or save a new backup.`
  }
  if (!confirmed) {
    // Maybe the last copy of something that was deleted to make room.
    return 'What these files hold is no longer in the vault, so there is nothing to compare it with. Keep them if you still want it.'
  }
  if (!left) return undefined
  return `${count(left, 'item')} ${left === 1 ? 'is' : 'are'} in no checked backup yet. Choose all files of the backup, or save it again.`
}

/** The files of a backup, each with the button that saves it. */
function Save({ plan: { files, whole } }: { plan: Plan }) {
  const { vault } = useSession()
  if (whole) {
    const save = () => {
      if (!canShare(whole)) return download(vault, whole)
      share(whole).catch(() => download(vault, whole))
    }
    return (
      <>
        <Text>
          {count(files[0]?.items ?? 0, 'item')}, {formatBytes(whole.size)}.
        </Text>
        <Button onClick={save}>Save the backup</Button>
      </>
    )
  }
  return (
    <>
      <Text>
        {files.length === 1 ? 'The file goes' : 'These files go'} to your downloads
        {files.length === 1 ? '' : ', one after another'}. Keep Obscura open until{' '}
        {files.length === 1 ? 'it is' : 'they are'} complete: locking the vault stops it.
      </Text>
      <ul className="divide-y divide-line">
        {files.map(({ name, bytes }, index) => (
          <SavedFile key={name} name={name} bytes={bytes} title={`Part ${index + 1}`} />
        ))}
      </ul>
    </>
  )
}

function SavedFile({ name, bytes, title }: { name: string; bytes: number; title: string }) {
  const session = useSession()
  const exports = useStore(session.exports)
  const state = exports.get(name)?.outcome
  const busy = [...exports.values()].some(({ outcome }) => outcome === 'started')
  const [failure, setFailure] = useState<string>()
  const failed = state === 'failed' || state === 'cancelled'
  const save = () => {
    setFailure(undefined)
    session.vault
      .openBackupFile(name)
      .then(downloadUrl)
      .catch((error: unknown) => setFailure(messageFor(error)))
  }
  return (
    <li className="py-3">
      <div className="flex items-center justify-between gap-4">
        <p>
          <span className="block text-[1.0625rem]">{title}</span>
          <span className="tabular block text-[0.8125rem] text-faint">{formatBytes(bytes)}</span>
        </p>
        <Button
          size="small"
          variant={state === 'done' ? 'secondary' : 'primary'}
          aria-label={`Save ${title.toLowerCase()}`}
          disabled={busy}
          onClick={save}
        >
          {state === 'started' ? 'Saving…' : state === 'done' ? 'Save again' : 'Save'}
        </Button>
      </div>
      {failed && (
        <ErrorText className="mt-2">
          This file is not complete. Delete it from your downloads and save it again.
        </ErrorText>
      )}
      {failure && <ErrorText className="mt-2">{failure}</ErrorText>}
    </li>
  )
}

const isFailed = ({ state }: { state: { status: string } }) => state.status === 'error'

export function Restore() {
  const session = useSession()
  const { running, failure, run } = useTask()
  const [files, setFiles] = useState<File[]>()
  const [result, setResult] = useState<RestoreResult>()
  const picker = useRef<HTMLInputElement>(null)

  const restore = (chosen: File[], withDeleted = false) => {
    session.keep()
    setFiles(chosen)
    setResult(undefined)
    run('Restoring', async (options) => {
      try {
        setResult(await session.vault.restoreBackup(chosen, withDeleted, options))
      } finally {
        // Also what came before a failure is in the vault now.
        await session.refresh()
        session.transfers.retryDamaged()
        const failed = { queryKey: ['thumbnail'], predicate: isFailed }
        await session.queries.resetQueries(failed)
        await session.queries.invalidateQueries({ queryKey: ['vault'] })
      }
    })
  }
  // A vault that was just opened from a backup is still empty.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per opening.
  useEffect(() => {
    const waiting = session.takeBackup()
    if (waiting) restore(waiting)
  }, [])

  if (running) return <Running {...running} />
  return (
    <div className="flex flex-col gap-5">
      {result && files ? (
        <Outcome result={result} onRestoreDeleted={() => restore(files, true)} />
      ) : (
        <Text>
          Adds what the backup holds and the vault lacks, and repairs what is damaged on this
          device. If you have several files, choose all of them.
        </Text>
      )}
      {failure && <ErrorText>{failure}</ErrorText>}
      <Button
        variant={result ? 'secondary' : 'primary'}
        onClick={() => {
          expectSystemSheet()
          picker.current?.click()
        }}
      >
        {result ? 'Choose other files' : 'Choose files'}
      </Button>
      <BackupPicker picker={picker} onChoose={(chosen) => restore(chosen)} />
    </div>
  )
}

function Outcome(props: { result: RestoreResult; onRestoreDeleted: () => void }) {
  const { result, onRestoreDeleted } = props
  const { restored, repaired, present, deleted, damaged, cutOff, filesMissing, lacking } = result
  return (
    <>
      <div role="status">
        <p className="text-[1.0625rem]">
          {[
            restored && `${count(restored, 'item')} restored.`,
            repaired && `${count(repaired, 'damaged item')} repaired.`,
          ]
            .filter(Boolean)
            .join(' ') || 'Nothing was added.'}
        </p>
        {present > 0 && (
          <p className="mt-1 text-[0.9375rem] text-muted">
            {count(present, 'item')} {present === 1 ? 'was' : 'were'} in the vault already.
          </p>
        )}
      </div>
      {damaged > 0 && (
        <ErrorText>
          {count(damaged, 'item')} in these files {damaged === 1 ? 'is' : 'are'} damaged or
          incomplete. Try another copy of the backup.
        </ErrorText>
      )}
      {cutOff && (
        <ErrorText>
          A file ends too early, so items may be missing. Copy it again from where you keep it.
        </ErrorText>
      )}
      {filesMissing && (
        <ErrorText>
          This backup has more files than you chose. Choose all of them to get everything back.
        </ErrorText>
      )}
      {lacking > 0 && !filesMissing && (
        <ErrorText>
          When this backup was made, the vault had {count(lacking, 'more item')}. Choose your other
          backup files as well.
        </ErrorText>
      )}
      {deleted > 0 && (
        <div>
          <Text>
            {count(deleted, 'item')} {deleted === 1 ? 'was' : 'were'} left out, because you deleted{' '}
            {deleted === 1 ? 'it' : 'them'} on this device.
          </Text>
          <Button variant="secondary" className="mt-3 w-full" onClick={onRestoreDeleted}>
            Restore {deleted === 1 ? 'it' : 'them'} as well
          </Button>
        </div>
      )}
    </>
  )
}
