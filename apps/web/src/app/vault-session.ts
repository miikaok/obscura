// Everything the page holds while the vault is open. Created on unlock, thrown
// away on lock. Decrypted names and media stay in here; the query cache only
// ever sees counts and flags.
import type { ExportResult, Item, Library, Vault } from '@obscura/sdk'
import { QueryClient } from '@tanstack/react-query'
import { createContext, use } from 'react'
import { Store } from '../lib/store'
import { Activity } from './activity'
import { TransferQueue } from './transfers'

const nothing: Library = { items: [], unfinished: [], damaged: 0, missing: [], returned: [] }
const byDate = (a: Item, b: Item) => b.createdMs - a.createdMs

export class VaultSession {
  readonly queries = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Number.POSITIVE_INFINITY, retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
  readonly library = new Store<Library>(nothing)
  /** Object URLs of decrypted thumbnails, by file. */
  readonly thumbnails = new Store<ReadonlyMap<string, string>>(new Map())
  readonly transfers: TransferQueue
  readonly activity = new Activity()
  /** The latest streamed export of each file. A missing entry means not started. */
  readonly exports = new Store<ReadonlyMap<string, ExportResult>>(new Map())
  /** By token, because a file can be exported again while it is. */
  readonly #exportEnds = new Map<string, () => void>()

  constructor(readonly vault: Vault) {
    this.transfers = new TransferQueue(this)
  }

  refresh = (): Promise<void> => this.queries.invalidateQueries({ queryKey: ['library'] })

  async loadLibrary(signal: AbortSignal): Promise<'ready'> {
    const library = await this.vault.library(signal)
    this.vault.signal.throwIfAborted()
    library.items.sort(byDate)
    this.library.set(library)
    this.transfers.continueWith(library.items.filter((item) => item.onlyHere))
    return 'ready'
  }

  /** An item that was just encrypted. It is ready to use before its upload. */
  addItem(item: Item): void {
    this.library.set((current) => ({
      ...current,
      items: [...current.items.filter(({ fileId }) => fileId !== item.fileId), item].sort(byDate),
      unfinished: current.unfinished.filter(({ fileId }) => fileId !== item.fileId),
    }))
  }

  markStored(fileId: string): void {
    this.library.set((current) => ({
      ...current,
      items: current.items.map((item) =>
        item.fileId === fileId ? { ...item, onlyHere: false } : item,
      ),
    }))
  }

  /** Takes an item that no longer exists off the screen. */
  dropItem(fileId: string): void {
    this.library.set((current) => ({
      ...current,
      items: current.items.filter((item) => item.fileId !== fileId),
    }))
    const url = this.thumbnails.get().get(fileId)
    if (!url) return
    this.vault.revokeUrl(url)
    this.thumbnails.set((current) => {
      const next = new Map(current)
      next.delete(fileId)
      return next
    })
  }

  async acceptChanges(): Promise<void> {
    await this.vault.acceptChanges()
    await this.refresh()
  }

  async loadThumbnail(fileId: string, signal: AbortSignal): Promise<'ready'> {
    if (!this.thumbnails.get().has(fileId)) {
      const bytes = await this.vault.thumbnail(fileId, signal)
      const url = this.vault.createUrl(new Blob([bytes], { type: 'image/jpeg' }))
      this.thumbnails.set((current) => new Map(current).set(fileId, url))
    }
    return 'ready'
  }

  /** Gives up an unfinished import. */
  async discard(fileId: string): Promise<void> {
    await this.vault.cancelImport(fileId)
    this.library.set((current) => ({
      ...current,
      unfinished: current.unfinished.filter((item) => item.fileId !== fileId),
    }))
    await this.queries.invalidateQueries({ queryKey: ['vault'] })
  }

  async remove(fileId: string): Promise<void> {
    await this.vault.delete(fileId)
    this.transfers.forget(fileId)
    this.dropItem(fileId)
    await this.queries.invalidateQueries({ queryKey: ['vault'] })
  }

  /**
   * From its first byte to its last, an export keeps the vault from locking for
   * inactivity. One that the user declined never starts.
   */
  exportChanged(result: ExportResult): void {
    const { fileId, token, outcome } = result
    if (outcome === 'started') {
      this.exports.set((current) => new Map(current).set(fileId, result))
      void this.activity.during(() => new Promise<void>((end) => this.#exportEnds.set(token, end)))
      return
    }
    if (this.exports.get().get(fileId)?.token === token) {
      this.exports.set((current) => new Map(current).set(fileId, result))
    }
    this.#exportEnds.get(token)?.()
    this.#exportEnds.delete(token)
  }

  dispose(): void {
    this.activity.end()
    this.transfers.dispose()
    this.queries.cancelQueries()
    this.queries.clear()
    this.library.set(nothing)
    this.thumbnails.set(new Map())
  }
}

export const SessionContext = createContext<VaultSession | null>(null)

export function useSession(): VaultSession {
  const session = use(SessionContext)
  if (!session) throw new Error('No open vault')
  return session
}
