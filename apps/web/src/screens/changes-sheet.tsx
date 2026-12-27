import type { Remembered } from '@obscura/sdk'
import { useMutation } from '@tanstack/react-query'
import { closeLayer, openLayer } from '../app/layers'
import { useSession } from '../app/vault-session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { formatDate } from '../lib/format'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'

/** What the storage says about the vault that this device knows to be otherwise. */
export function StorageChanges() {
  const session = useSession()
  const { missing, returned } = useStore(session.library)
  const local = useStore(session.local)
  const accept = useMutation({
    mutationFn: () => session.acceptChanges(),
    onSuccess: () => closeLayer(),
  })
  const check = useMutation({ mutationFn: () => session.refresh() })
  if (!missing.length && !returned.length) {
    return (
      <p className="py-6 text-[1.0625rem] text-muted">
        {local ? 'Everything is here.' : 'The storage and this device agree.'}
      </p>
    )
  }
  if (local) {
    return (
      <div className="flex flex-col gap-6">
        <Items
          title="Missing"
          text="These were in the vault, and you did not delete them. The browser lost them, for example when space ran out."
          items={missing}
        />
        {accept.isError && <ErrorText>{messageFor(accept.error)}</ErrorText>}
        <div className="flex flex-col gap-2">
          <Button onClick={() => openLayer({ type: 'restore' })}>Restore from a backup</Button>
          <Button variant="danger" disabled={accept.isPending} onClick={() => accept.mutate()}>
            Forget them
          </Button>
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-6">
      <Items
        title="Missing"
        text="These were in the vault, and nothing proves that you deleted them. The storage lost, changed or hides them."
        items={missing}
      />
      <Items
        title="Back again"
        text="You deleted these, but the storage lists them again. They are not shown in the library."
        items={returned}
      />
      <p className="text-[0.9375rem] leading-snug text-muted">
        If you restored a backup of the storage yourself, this is expected. Otherwise someone may
        have tampered with it. Do not delete originals you still have.
      </p>
      {accept.isError && <ErrorText>{messageFor(accept.error)}</ErrorText>}
      <div className="flex flex-col gap-2">
        <Button disabled={check.isPending} onClick={() => check.mutate()}>
          {check.isPending ? 'Checking…' : 'Check again'}
        </Button>
        <Button variant="danger" disabled={accept.isPending} onClick={() => accept.mutate()}>
          Accept what the storage has
        </Button>
      </div>
    </div>
  )
}

function Items({ title, text, items }: { title: string; text: string; items: Remembered[] }) {
  if (!items.length) return null
  return (
    <section>
      <h2 className="text-[0.9375rem] font-medium">{title}</h2>
      <p className="mt-1 text-[0.9375rem] leading-snug text-muted">{text}</p>
      <ul className="mt-2 divide-y divide-line">
        {items.map(({ id, name, createdMs }) => (
          <li key={id} className="flex items-baseline justify-between gap-4 py-2.5">
            <span className="truncate text-[1.0625rem]">{name}</span>
            <span className="tabular shrink-0 text-[0.8125rem] text-faint">
              {formatDate(createdMs)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
