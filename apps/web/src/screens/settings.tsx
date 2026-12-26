import { useQuery } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { openLayer } from '../app/layers'
import { isInstalled } from '../app/platform'
import { lock } from '../app/session'
import { useSession } from '../app/vault-session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { Progress } from '../components/ui/progress'
import { formatBytes } from '../lib/format'
import { messageFor } from '../lib/messages'

export function Settings() {
  const { vault } = useSession()
  const status = useQuery({
    queryKey: ['vault'],
    queryFn: ({ signal }) => vault.status(signal),
  })
  const { data } = status
  return (
    <div className="flex flex-col gap-7">
      <section>
        <h2 className="text-[0.9375rem] font-medium">Storage</h2>
        {data && (
          <>
            {data.capBytes !== null && (
              <Progress
                className="mt-3"
                label="Storage used"
                value={data.usedBytes / data.capBytes}
              />
            )}
            <p className="tabular mt-2 text-[0.9375rem] text-muted">
              {formatBytes(data.usedBytes)}
              {data.capBytes === null ? '' : ` of ${formatBytes(data.capBytes)}`} used
            </p>
          </>
        )}
        {status.isError && <ErrorText className="mt-2">{messageFor(status.error)}</ErrorText>}
      </section>

      <section>
        <h2 className="text-[0.9375rem] font-medium">Access</h2>
        {data && (
          <ul className="mt-2 flex flex-col gap-2 text-[0.9375rem] leading-snug text-muted">
            <li>
              To add another device, open Obscura there and use the recovery phrase, with a storage
              key of its own.
            </li>
            <li>To lock out a lost phone, delete its storage key at your storage provider.</li>
            <li>
              {data.credentialSyncable
                ? 'Your passkey may sync through your password manager.'
                : 'Your passkey stays on this device.'}
            </li>
            <li>
              The vault locks when you leave the app and after two minutes without activity.
              {isInstalled
                ? ''
                : ' This is the browser version, separate from the Home Screen app.'}
            </li>
          </ul>
        )}
      </section>

      <div className="flex flex-col gap-2">
        <Entry
          title="Replace the storage key"
          text="If the old one expired, was deleted or may have leaked."
          onClick={() => openLayer({ type: 'storage-key' })}
        />
        <Entry
          title="Test this device"
          text="Runs the full round trip with synthetic media, and a benchmark."
          onClick={() => openLayer({ type: 'device-test' })}
        />
      </div>

      <Button variant="secondary" onClick={() => lock('manual')}>
        Lock now
      </Button>
    </div>
  )
}

function Entry({ title, text, onClick }: { title: string; text: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-mx-2 flex items-center justify-between gap-4 rounded-xl px-2 py-2 text-left active:bg-light/5"
    >
      <span>
        <span className="block text-[0.9375rem] font-medium">{title}</span>
        <span className="block text-[0.9375rem] leading-snug text-muted">{text}</span>
      </span>
      <ChevronRight className="size-5 shrink-0 text-faint" strokeWidth={1.75} aria-hidden="true" />
    </button>
  )
}
