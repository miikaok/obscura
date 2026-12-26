// Entry point of the dedicated vault worker. Terminating it is how the vault
// locks, so all session state must stay inside this thread.
import type { BenchmarkOptions } from './bench'
import type { Bytes } from './bytes'
import { loadCore } from './core'
import { VaultEngine } from './engine'
import { asObscuraError, ObscuraError } from './errors'
import { hashFile } from './media'
import { browserOutbox } from './outbox'
import { type FromWorker, PROGRESS, SIGNAL, type ToWorker } from './rpc'
import { indexedDbMemory, indexedDbRecords, indexedDbStore, type KdfParams } from './store'
import { startKdfWorker } from './trusted'

const send = (message: FromWorker, transfer: Transferable[] = []) =>
  postMessage(message, { transfer })

const engine = new VaultEngine(
  {
    fetch: (url, init) => fetch(url, init),
    store: indexedDbStore,
    memory: indexedDbMemory,
    records: indexedDbRecords,
    outbox: browserOutbox,
    stretchPin,
  },
  (event) => send({ type: 'event', event }),
)
const calls = new Map<number, AbortController>()

function stretchPin(pin: Bytes, salt: Bytes, params: KdfParams): Promise<Bytes> {
  const worker = startKdfWorker()
  return new Promise<Bytes>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<Bytes | null>) =>
      data ? resolve(data) : reject(new ObscuraError('unexpected', undefined, 'kdf'))
    worker.onerror = () => reject(new ObscuraError('unexpected', undefined, 'kdf'))
    worker.postMessage({ pin, salt, params }, [pin.buffer])
  }).finally(() => worker.terminate())
}

const extra = {
  hashFile,
  benchmark: async (...args: unknown[]) => {
    const { runBenchmark } = await import('./bench/run')
    const [options, signal] = args as [BenchmarkOptions, AbortSignal]
    return runBenchmark(stretchPin, options, signal)
  },
}

addEventListener('message', async ({ data, ports }: MessageEvent<ToWorker>) => {
  if (data.type === 'cancel') {
    calls.get(data.id)?.abort()
    return
  }
  if (data.type === 'stream') {
    // Tokens only exist once the core has been loaded.
    const [port] = ports
    if (port) engine.serveStream(data.token, data.range, port)
    return
  }

  const { id, operation } = data
  const abort = new AbortController()
  calls.set(id, abort)
  const args = data.args.map((arg) => {
    if (arg === SIGNAL) return abort.signal
    if (arg === PROGRESS) return (bytes: number) => send({ type: 'progress', id, bytes })
    return arg
  })
  try {
    await loadCore()
    const target = (operation in extra ? extra : engine) as Record<
      string,
      (...args: unknown[]) => unknown
    >
    const value = await target[operation]?.(...args)
    send({ type: 'result', id, value }, value instanceof ArrayBuffer ? [value] : [])
  } catch (error) {
    const { code, attempts, detail } = asObscuraError(error)
    send({ type: 'failure', id, error: { code, attempts, detail } })
  } finally {
    calls.delete(id)
  }
})
