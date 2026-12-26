// Argon2id needs 64 MiB, which WebAssembly never gives back. It therefore runs
// in its own worker, which exits after one PIN and takes its memory with it.
import { wipe } from './bytes'
import { core, loadCore } from './core'
import type { KdfParams } from './store'

export interface KdfRequest {
  pin: Uint8Array
  salt: Uint8Array
  params: KdfParams
}

addEventListener('message', async ({ data }: MessageEvent<KdfRequest>) => {
  const { pin, salt, params } = data
  try {
    await loadCore()
    const key = core.derivePinKey(pin, salt, params.memoryKib, params.passes, params.lanes)
    postMessage(key, { transfer: [key.buffer] })
  } catch {
    postMessage(null)
  } finally {
    wipe(pin)
  }
})
