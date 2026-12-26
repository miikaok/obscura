// Everything the page holds while the vault is open. Created on unlock, thrown
// away on lock. Decrypted names and media stay in here; the query cache only
// ever sees counts and flags.
import type { ExportResult, Item, PendingImport, Vault } from '@obscura/sdk'
import { QueryClient } from '@tanstack/react-query'
import { createContext, use } from 'react'
import { Store } from '../lib/store'
import { Activity } from './activity'
import { TransferQueue } from './transfers'

export interface LibraryState {
  items: Item[]
  pending: PendingImport[]
  damaged: number
}

export class VaultSession {
  readonly queries = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Number.POSITIVE_INFINITY, retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
  readonly library = new Store<LibraryState>({ items: [], pending: [], damaged: 0 })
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

  async loadLibrary(signal: AbortSignal): Promise<{ items: number; pending: number }> {
    const { items, pending, damaged } = await this.vault.library(signal)
    this.vault.signal.throwIfAborted()
    items.sort((a, b) => b.createdMs - a.createdMs)
    this.library.set({ items, pending, damaged })
    return { items: items.length, pending: pending.length }
  }

  async loadThumbnail(fileId: string, signal: AbortSignal): Promise<'ready'> {
    if (!this.thumbnails.get().has(fileId)) {
      const bytes = await this.vault.thumbnail(fileId, signal)
      const url = this.vault.createUrl(new Blob([bytes], { type: 'image/jpeg' }))
      this.thumbnails.set((current) => new Map(current).set(fileId, url))
    }
    return 'ready'
  }

  /** Gives up an import. If it was published after all, it stays and appears. */
  async discard(fileId: string): Promise<void> {
    await this.vault.cancelImport(fileId)
    this.library.set((current) => ({
      ...current,
      pending: current.pending.filter((item) => item.fileId !== fileId),
    }))
    await this.refresh()
    await this.queries.invalidateQueries({ queryKey: ['vault'] })
  }

  async remove(fileId: string): Promise<void> {
    await this.vault.delete(fileId)
    this.library.set((current) => ({
      ...current,
      items: current.items.filter((item) => item.fileId !== fileId),
    }))
    const url = this.thumbnails.get().get(fileId)
    if (url) {
      this.vault.revokeUrl(url)
      this.thumbnails.set((current) => {
        const next = new Map(current)
        next.delete(fileId)
        return next
      })
    }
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
    this.library.set({ items: [], pending: [], damaged: 0 })
    this.thumbnails.set(new Map())
  }
}

export const SessionContext = createContext<VaultSession | null>(null)

export function useSession(): VaultSession {
  const session = use(SessionContext)
  if (!session) throw new Error('No open vault')
  return session
}
