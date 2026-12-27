// Hands an original to the system. Small files are verified completely before
// the user can save them; large ones are streamed and verified on the way.
import type { Item, Vault } from '@obscura/sdk'
import { expectSystemSheet } from '../app/session'
import type { VaultSession } from '../app/vault-session'

/** Larger originals would need too much memory as one file object on a phone. */
export const MAX_FILE_OBJECT_BYTES = 300_000_000

export const fitsInMemory = (item: Item): boolean => item.size <= MAX_FILE_OBJECT_BYTES

export interface VerifiedOriginal {
  file: File
  digest: string
}

export async function prepareOriginal(
  vault: Vault,
  item: Item,
  options: { signal: AbortSignal; onProgress: (bytes: number) => void },
): Promise<VerifiedOriginal> {
  const { blob, digest } = await vault.read(item.fileId, options)
  const file = new File([blob], item.name, { type: item.mime, lastModified: item.createdMs })
  return { file, digest }
}

export const canShare = (file: File): boolean => navigator.canShare?.({ files: [file] }) ?? false

/** Needs a tap. Returns false when the user closed the share sheet. */
export async function share(file: File): Promise<boolean> {
  expectSystemSheet()
  try {
    await navigator.share({ files: [file] })
    return true
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false
    throw error
  }
}

export function download(vault: Vault, file: File): void {
  const url = vault.createUrl(file)
  follow(url, file.name)
  setTimeout(() => vault.revokeUrl(url), 60_000)
}

export async function downloadStream(session: VaultSession, item: Item): Promise<void> {
  downloadUrl(await session.vault.openStream(item.fileId, 'export'))
}

/** The service worker answers this navigation with an attachment. */
export const downloadUrl = (url: string): void => follow(url)

function follow(url: string, name?: string): void {
  const link = document.createElement('a')
  link.href = url
  if (name) link.download = name
  document.body.append(link)
  link.click()
  link.remove()
}
