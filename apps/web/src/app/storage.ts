// Where this copy of Obscura keeps vaults. Whoever deploys it decides that, and
// the page's security policy lets it talk to no other address.
import { ObscuraError, type StorageSettings } from '@obscura/sdk'

export type StoragePlace = Omit<StorageSettings, 'accessKeyId' | 'secretAccessKey'>

export async function loadStoragePlace(): Promise<StoragePlace> {
  let response: Response
  try {
    response = await fetch('/storage.json', { cache: 'no-store', credentials: 'omit' })
  } catch {
    throw new ObscuraError('offline')
  }
  const place = await response.json().catch(() => undefined)
  if (!response.ok || typeof place?.url !== 'string') {
    throw new ObscuraError('storage_unreachable', undefined, 'not configured')
  }
  return {
    url: place.url,
    region: typeof place.region === 'string' ? place.region : '',
    capBytes: typeof place.capBytes === 'number' ? place.capBytes : null,
  }
}
