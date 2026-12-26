// The page enforces Trusted Types. These are the only script URLs it may load.
import kdfWorkerUrl from './kdf-worker.ts?worker&url'
import vaultWorkerUrl from './vault-worker.ts?worker&url'

interface TrustedPolicy {
  createScriptURL(url: string): string
}
interface TrustedTypesFactory {
  createPolicy(name: string, rules: TrustedPolicy): TrustedPolicy
}

const SERVICE_WORKER_URL = '/sw.js'
const allowed = new Set([kdfWorkerUrl, vaultWorkerUrl, SERVICE_WORKER_URL])
const rules: TrustedPolicy = {
  createScriptURL(url) {
    if (!allowed.has(url)) throw new TypeError('Script URL is not allowed')
    return url
  },
}
const { trustedTypes } = globalThis as { trustedTypes?: TrustedTypesFactory }
const policy = trustedTypes?.createPolicy('obscura', rules) ?? rules

export const startVaultWorker = () =>
  new Worker(policy.createScriptURL(vaultWorkerUrl), { type: 'module', name: 'vault' })
export const startKdfWorker = () =>
  new Worker(policy.createScriptURL(kdfWorkerUrl), { type: 'module', name: 'kdf' })
export const registerServiceWorker = () =>
  navigator.serviceWorker.register(policy.createScriptURL(SERVICE_WORKER_URL), {
    scope: '/',
    updateViaCache: 'none',
  })
