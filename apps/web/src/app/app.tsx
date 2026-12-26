import type { Item } from '@obscura/sdk'
import { QueryClientProvider } from '@tanstack/react-query'
import { AnimatePresence, MotionConfig } from 'motion/react'
import { lazy, type ReactNode, Suspense, useEffect, useRef } from 'react'
import { isInterrupted } from '../acceptance/run'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { Sheet } from '../components/ui/sheet'
import { useStore } from '../lib/store'
import { StorageChanges } from '../screens/changes-sheet'
import { CreateVault } from '../screens/create'
import { DeleteItem } from '../screens/delete-sheet'
import { ExportOriginal } from '../screens/export-sheet'
import { Library } from '../screens/library'
import { LockScreen } from '../screens/lock-screen'
import { RecoverVault } from '../screens/recover'
import { Settings } from '../screens/settings'
import { ReplaceStorageKey } from '../screens/storage-key'
import { TransferList } from '../screens/transfers'
import { Viewer } from '../screens/viewer'
import { Welcome } from '../screens/welcome'
import { closeLayer, type Layer, layers, openLayer } from './layers'
import { phase } from './session'
import { SessionContext, type VaultSession } from './vault-session'

const DeviceTest = lazy(() =>
  import('../acceptance/device-test').then((module) => ({ default: module.DeviceTest })),
)

export function App() {
  return (
    <MotionConfig reducedMotion="user">
      <Screen />
    </MotionConfig>
  )
}

function Screen() {
  const current = useStore(phase)
  switch (current.name) {
    case 'starting':
      return (
        <div className="screen items-center justify-center">
          <Loader
            label="Starting"
            className="size-18 motion-safe:animate-[appear_0.4s_0.3s_ease-out_backwards]"
          />
        </div>
      )
    case 'failed':
      return (
        <main className="screen items-center justify-center px-6 text-center">
          <h1 className="text-[1.375rem] font-medium">Obscura did not start</h1>
          <p className="mt-2 mb-8 max-w-72 text-[1.0625rem] text-balance leading-snug text-muted">
            A part of the app is missing. Check your connection, then try again.
          </p>
          <Button size="pill" onClick={() => location.reload()}>
            Try again
          </Button>
        </main>
      )
    case 'welcome':
      return <Welcome />
    case 'create':
      return <CreateVault />
    case 'recover':
      return <RecoverVault />
    case 'locked':
      return <LockScreen reason={current.reason} />
    case 'unlocked':
      return <OpenVault session={current.session} />
  }
}

function OpenVault({ session }: { session: VaultSession }) {
  useEffect(() => {
    if (isInterrupted()) openLayer({ type: 'device-test' })
  }, [])
  return (
    <SessionContext value={session}>
      <QueryClientProvider client={session.queries}>
        <Library />
        <Layers session={session} />
      </QueryClientProvider>
    </SessionContext>
  )
}

function Layers({ session }: { session: VaultSession }) {
  const stack = useStore(layers)
  const { items } = useStore(session.library)
  const find = <T extends Layer['type']>(type: T) =>
    stack.find((layer): layer is Extract<Layer, { type: T }> => layer.type === type)
  const itemOf = (layer: { fileId: string } | undefined) =>
    items.find((item) => item.fileId === layer?.fileId)

  // One sheet at a time: a new one takes the place of the last.
  const top = stack.at(-1)?.type
  const viewer = find('viewer')
  const viewed = itemOf(viewer)
  return (
    <>
      <AnimatePresence>
        {viewer && viewed && <Viewer key={viewed.fileId} item={viewed} origin={viewer.origin} />}
      </AnimatePresence>
      <ItemSheet title="Save original" item={itemOf(find('export'))}>
        {(item) => <ExportOriginal item={item} />}
      </ItemSheet>
      <ItemSheet title="Delete this item?" item={itemOf(find('delete'))}>
        {(item) => <DeleteItem item={item} />}
      </ItemSheet>
      <Sheet open={top === 'transfers'} onClose={closeLayer} title="Imports">
        <TransferList />
      </Sheet>
      <Sheet open={top === 'changes'} onClose={closeLayer} title="Changed in the storage">
        <StorageChanges />
      </Sheet>
      <Sheet open={top === 'settings'} onClose={closeLayer} title="Settings">
        <Settings />
      </Sheet>
      <Sheet open={top === 'storage-key'} onClose={closeLayer} title="Replace the storage key">
        <ReplaceStorageKey />
      </Sheet>
      <Sheet open={top === 'device-test'} onClose={closeLayer} title="Test this device">
        <Suspense fallback={<Loader label="Loading" className="mx-auto my-10" />}>
          <DeviceTest />
        </Suspense>
      </Sheet>
    </>
  )
}

interface ItemSheetProps {
  title: string
  item: Item | undefined
  children: (item: Item) => ReactNode
}

/** Keeps showing its item while the closing animation runs. */
function ItemSheet({ title, item, children }: ItemSheetProps) {
  const last = useRef(item)
  if (item) last.current = item
  return (
    <Sheet open={Boolean(item)} onClose={closeLayer} title={title}>
      {last.current && children(last.current)}
    </Sheet>
  )
}
