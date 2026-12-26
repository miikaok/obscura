import { Share, SquarePlus } from 'lucide-react'
import { useState } from 'react'
import { isAppleTouch, isInstalled } from '../app/platform'
import { phase } from '../app/session'
import { Button } from '../components/ui/button'
import { Step } from './step'

export function Welcome({ unfinished }: { unfinished?: boolean | undefined }) {
  const [installing, setInstalling] = useState(false)
  if (installing) return <Install onBack={() => setInstalling(false)} />
  const start = () => {
    if (isAppleTouch && !isInstalled) setInstalling(true)
    else phase.set({ name: 'create' })
  }
  return (
    <main className="screen justify-end">
      <img
        src="/brand/welcome.jpg"
        alt=""
        className="pointer-events-none absolute inset-0 size-full object-cover object-bottom"
      />
      <div className="relative mx-auto w-full max-w-lg px-6 pb-[max(calc(var(--inset-bottom)+0.5rem),1.25rem)]">
        <h1 className="text-[2.5rem] leading-none font-semibold tracking-[-0.03em]">Obscura</h1>
        <p className="mt-3 max-w-80 text-[1.0625rem] leading-snug text-muted">
          A dark room for your photos and videos. They are encrypted on this device before they are
          stored, and only you hold the keys.
        </p>
        {unfinished && (
          <p role="alert" className="mt-5 max-w-80 text-[0.9375rem] leading-snug text-danger">
            The last setup did not finish. If you were creating a vault, start again: the phrase
            from that attempt opens nothing. If you were recovering one, your phrase still works.
          </p>
        )}
        <div className="mt-8 flex flex-col gap-2">
          <Button onClick={start}>Create a vault</Button>
          <Button variant="quiet" onClick={() => phase.set({ name: 'recover' })}>
            I have a recovery phrase
          </Button>
        </div>
      </div>
    </main>
  )
}

function Install({ onBack }: { onBack: () => void }) {
  return (
    <Step
      title="Add Obscura to your Home Screen first"
      onBack={onBack}
      footer={
        <Button variant="quiet" onClick={() => phase.set({ name: 'create' })}>
          Continue in Safari instead
        </Button>
      }
    >
      <p className="mt-3 text-[1.0625rem] leading-snug text-muted">
        Safari and the Home Screen app keep separate storage. A vault set up here would have to be
        opened again there with the recovery phrase.
      </p>
      <ol className="mt-8 flex flex-col gap-5 text-[1.0625rem]">
        <li className="flex items-center gap-4">
          <Share className="size-6 shrink-0 text-accent" strokeWidth={1.5} aria-hidden="true" />
          Tap Share in Safari’s toolbar.
        </li>
        <li className="flex items-center gap-4">
          <SquarePlus
            className="size-6 shrink-0 text-accent"
            strokeWidth={1.5}
            aria-hidden="true"
          />
          Choose Add to Home Screen.
        </li>
        <li className="flex items-center gap-4">
          <img src="/brand/icon.svg" alt="" className="size-6 shrink-0" />
          Open Obscura from the Home Screen.
        </li>
      </ol>
    </Step>
  )
}
