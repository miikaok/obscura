import type { VaultStatus } from '@obscura/sdk'
import { useQuery } from '@tanstack/react-query'
import { openLayer } from '../app/layers'
import { isInstalled } from '../app/platform'
import { lock } from '../app/session'
import { useSession } from '../app/vault-session'
import { Button } from '../components/ui/button'
import { Entry } from '../components/ui/entry'
import { ErrorText } from '../components/ui/notice'
import { Progress } from '../components/ui/progress'
import { count, formatBytes, formatDate } from '../lib/format'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'

export function Settings() {
  const session = useSession()
  const { vault } = session
  const local = useStore(session.local)
  const status = useQuery({
    queryKey: ['vault'],
    queryFn: ({ signal }) => vault.status(signal),
  })
  const { data } = status
  const kept = useQuery({
    queryKey: ['persisted'],
    queryFn: async () => (await navigator.storage?.persisted?.()) ?? false,
    enabled: local,
  })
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
              {local && ', only on this device'}
            </p>
            {data.backup && (
              <p className="mt-1 text-[0.9375rem] leading-snug text-muted">
                {describeBackup(data.backup)}
              </p>
            )}
            {kept.data === false && data.usedBytes > 0 && (
              <p className="mt-1 text-[0.9375rem] leading-snug text-muted">
                This browser has not agreed to keep it when space runs out, so keep a recent backup.
              </p>
            )}
          </>
        )}
        {status.isError && <ErrorText className="mt-2">{messageFor(status.error)}</ErrorText>}
      </section>

      <section>
        <h2 className="text-[0.9375rem] font-medium">Access</h2>
        {data && (
          <ul className="mt-2 flex flex-col gap-2 text-[0.9375rem] leading-snug text-muted">
            {local ? (
              <li>
                If you lose this device, your backup files and the recovery phrase together open the
                vault on another one.
              </li>
            ) : (
              <>
                <li>
                  To add another device, open Obscura there and use the recovery phrase, with a
                  storage key of its own.
                </li>
                <li>To lock out a lost phone, delete its storage key at your storage provider.</li>
              </>
            )}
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
        {local ? (
          <>
            <Entry
              title="Back up"
              text="Save everything as encrypted files, or check files you saved."
              onClick={() => openLayer({ type: 'backup' })}
            />
            <Entry
              title="Add a storage bucket"
              text="Uploads encrypted copies, so that this is no longer the only one."
              onClick={() => openLayer({ type: 'storage-key', first: true })}
            />
          </>
        ) : (
          <Entry
            title="Replace the storage key"
            text="If the old one expired, was deleted or may have leaked."
            onClick={() => openLayer({ type: 'storage-key', first: false })}
          />
        )}
        <Entry
          title="Restore a backup"
          text="Adds what the files hold and the vault lacks."
          onClick={() => openLayer({ type: 'restore' })}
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

function describeBackup({ left, lastMs }: NonNullable<VaultStatus['backup']>): string {
  if (lastMs === null) return left ? 'Not backed up yet.' : ''
  if (!left) return `Everything is backed up. Last check ${formatDate(lastMs)}.`
  return `${count(left, 'item')} without a backup. Last check ${formatDate(lastMs)}.`
}
