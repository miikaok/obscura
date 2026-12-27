import type { Item } from '@obscura/sdk'
import { useMutation } from '@tanstack/react-query'
import { closeLayer } from '../app/layers'
import { useSession } from '../app/vault-session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { tapTick } from '../lib/haptics'
import { messageFor } from '../lib/messages'
import { useStore } from '../lib/store'

export function DeleteItem({ item }: { item: Item }) {
  const session = useSession()
  const local = useStore(session.local)
  const remove = useMutation({
    mutationFn: () => session.remove(item.fileId),
    // The confirmation and the viewer below it.
    onSuccess: () => closeLayer(2),
  })
  return (
    <>
      <p className="text-[1.0625rem] leading-snug text-muted">
        {local
          ? 'It is deleted from this device. Backups that hold it stay as they are. Its space goes to later imports.'
          : 'The vault holds the only copy it knows of. Deleting cannot be undone.'}
      </p>
      {remove.isError && <ErrorText className="mt-3">{messageFor(remove.error)}</ErrorText>}
      <div className="mt-6 flex flex-col gap-2">
        <Button
          ref={tapTick}
          variant="danger"
          className="relative"
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
        >
          {remove.isPending ? 'Deleting…' : 'Delete'}
        </Button>
        <Button variant="quiet" onClick={() => closeLayer()}>
          Keep
        </Button>
      </div>
    </>
  )
}
