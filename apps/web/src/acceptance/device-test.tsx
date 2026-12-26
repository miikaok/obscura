import type { BenchmarkReport } from '@obscura/sdk/bench'
import { Check, Circle, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { expectSystemSheet } from '../app/session'
import { useSession } from '../app/vault-session'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { cn } from '../lib/cn'
import { formatBytes } from '../lib/format'
import { useStore } from '../lib/store'
import {
  checkSavedCopy,
  continueTest,
  isInterrupted,
  removeTestMedia,
  report,
  runBenchmark,
  type StepId,
  type StepResult,
  startTest,
} from './run'
import { expected } from './synthetic'

const steps: [StepId, string][] = [
  ['photo', 'Import a photo'],
  ['interrupt', 'Lock in the middle of a film'],
  ['resume', 'Unlock and resume'],
  ['playback', 'Seek through the film'],
  ['export', 'Decrypt and compare originals'],
  ['saved', 'Check a saved copy'],
]

export function DeviceTest() {
  const session = useSession()
  const current = useStore(report)
  const [loops, setLoops] = useState(expected.film.variants[1]?.loops ?? 14)
  const [busy, setBusy] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  const picker = useRef<HTMLInputElement>(null)

  // Failures are part of the report, so nothing is left to handle here.
  const run = (action: () => Promise<unknown>) => {
    setBusy(true)
    session.activity
      .during(action)
      .catch(() => {})
      .finally(() => setBusy(false))
  }
  // After the unlock in the middle of the test, carry on by itself.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per opening.
  useEffect(() => {
    const player = video.current
    if (isInterrupted() && player) run(() => continueTest(session, player))
  }, [])

  const exported = current?.steps.export.status === 'passed'
  return (
    <div className="flex flex-col gap-6">
      <p className="text-[0.9375rem] leading-snug text-muted">
        The vault locks itself halfway through. Unlock it, and the test continues. Only synthetic
        media is used.
      </p>

      <fieldset disabled={busy}>
        <legend className="text-[0.9375rem] font-medium">Film size</legend>
        <div className="mt-2 grid grid-cols-3 gap-2">
          {expected.film.variants.map((variant) => (
            <label
              key={variant.loops}
              className="tabular grid min-h-11 cursor-pointer place-items-center rounded-xl bg-lifted text-[0.9375rem] text-muted has-checked:bg-light has-checked:text-room has-focus-visible:outline-2 has-focus-visible:outline-accent"
            >
              <input
                type="radio"
                name="film"
                className="sr-only"
                checked={loops === variant.loops}
                onChange={() => setLoops(variant.loops)}
              />
              {formatBytes(variant.size)}
            </label>
          ))}
        </div>
      </fieldset>

      {current && (
        <ol className="flex flex-col gap-4">
          {steps.map(([id, title]) => (
            <StepRow key={id} title={title} result={current.steps[id]}>
              {id === 'saved' && exported && !busy && (
                <Button
                  size="small"
                  variant="secondary"
                  className="mt-2"
                  onClick={() => {
                    expectSystemSheet()
                    picker.current?.click()
                  }}
                >
                  Choose saved copy
                </Button>
              )}
            </StepRow>
          ))}
        </ol>
      )}
      <video
        ref={video}
        muted
        playsInline
        tabIndex={-1}
        aria-hidden="true"
        className={cn(
          'aspect-video w-full rounded-xl bg-black',
          current?.steps.playback.status !== 'running' && 'hidden',
        )}
      />
      <input
        ref={picker}
        type="file"
        className="hidden"
        tabIndex={-1}
        aria-label="Saved copy"
        onChange={({ target }) => {
          const file = target.files?.[0]
          target.value = ''
          if (file) run(() => checkSavedCopy(session, file))
        }}
      />
      {current?.benchmark && <Benchmark {...current.benchmark} />}

      <div className="flex flex-col gap-2">
        <Button disabled={busy} onClick={() => run(() => startTest(session, loops))}>
          {busy ? 'Running…' : current ? 'Run again' : 'Start test'}
        </Button>
        {current && (
          <>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => run(() => runBenchmark(session))}
            >
              Run benchmark
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                run(() => navigator.clipboard.writeText(JSON.stringify(current, null, 2)))
              }
            >
              Copy report
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await removeTestMedia(session)
                  report.set(undefined)
                })
              }
            >
              Delete test media and report
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

interface StepRowProps {
  title: string
  result: StepResult
  children: ReactNode
}

const icons = {
  waiting: <Circle className="size-5 text-faint" strokeWidth={1.5} aria-label="Not run" />,
  running: <Loader label="Running" className="size-5 text-accent" />,
  passed: <Check className="size-5 text-accent" strokeWidth={2} aria-label="Passed" />,
  failed: <X className="size-5 text-danger" strokeWidth={2} aria-label="Failed" />,
}

const words = (key: string) =>
  key
    .replace(/([A-Z])/g, ' $1')
    .toLowerCase()
    .replace(/ ms$/, ' (ms)')

function StepRow({ title, result, children }: StepRowProps) {
  const values = Object.entries(result.values ?? {})
  return (
    <li className="flex gap-3" data-status={result.status}>
      <span className="mt-0.5 shrink-0">{icons[result.status]}</span>
      <div className="min-w-0 flex-1">
        <p className="text-[1.0625rem]">{title}</p>
        {result.note && (
          <p
            className={cn(
              'text-[0.9375rem] leading-snug',
              result.status === 'failed' ? 'text-danger' : 'text-muted',
            )}
          >
            {result.note}
          </p>
        )}
        {values.length > 0 && (
          <dl className="tabular mt-1.5 grid grid-cols-[1fr_auto] gap-x-4 text-[0.8125rem] text-faint">
            {values.map(([key, value]) => (
              <div key={key} className="contents">
                <dt>{words(key)}</dt>
                <dd className="text-right">{String(value)}</dd>
              </div>
            ))}
          </dl>
        )}
        {children}
      </div>
    </li>
  )
}

const names = { rust: 'Rust', typescript: 'TypeScript' }

function Benchmark({ rows, kdf, sizeMiB }: BenchmarkReport) {
  return (
    <section>
      <h3 className="text-[0.9375rem] font-medium">Benchmark</h3>
      <p className="mt-1 text-[0.8125rem] leading-snug text-faint">
        MB/s for {sizeMiB} MiB without network. Both use the same Web Crypto calls.
      </p>
      <table className="tabular mt-3 w-full text-[0.8125rem]">
        <thead className="text-left text-faint">
          <tr>
            <th className="font-normal">Core</th>
            <th className="text-right font-normal">Chunk</th>
            <th className="text-right font-normal">Import</th>
            <th className="text-right font-normal">Export</th>
          </tr>
        </thead>
        <tbody className="text-muted">
          {rows.map((row) => (
            <tr key={`${row.core}-${row.chunkMiB}`}>
              <td className="py-1">{names[row.core]}</td>
              <td className="text-right">{row.chunkMiB} MiB</td>
              <td className="text-right">{Math.round(row.importRate)}</td>
              <td className="text-right">{Math.round(row.exportRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="tabular mt-2 text-[0.8125rem] text-faint">
        One PIN: {Math.round(kdf.rust)} ms in Rust, {Math.round(kdf.typescript)} ms in TypeScript.
      </p>
    </section>
  )
}
