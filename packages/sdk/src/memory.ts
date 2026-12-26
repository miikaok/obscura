// What this device remembers about the vault, to notice when the server leaves
// out files or brings back deleted ones. Kept encrypted under the vault key, so
// the server can neither read nor imitate it.
import { type Bytes, utf8 } from './bytes'
import { openMemory, sealMemory, type VaultKeys } from './keys'

export interface MemoryStore {
  load(vaultId: Bytes): Promise<Bytes | undefined>
  save(vaultId: Bytes, memory: Bytes): Promise<void>
}

export interface Remembered {
  /** Record identifier. */
  id: string
  name: string
  createdMs: number
}

interface Content {
  live: [id: string, name: string, createdMs: number][]
  deleted: string[]
}

/** Hides roughly how much is remembered. JSON ignores the spaces at its end. */
const PADDING = 4096

export class VaultMemory {
  readonly #live = new Map<string, Remembered>()
  readonly #deleted = new Set<string>()
  #changed = false
  #saving: Promise<void> = Promise.resolve()

  private constructor(
    private readonly keys: VaultKeys,
    private readonly store: MemoryStore,
  ) {}

  /** Starts empty when there is nothing to read, as on a new device. */
  static async open(keys: VaultKeys, store: MemoryStore): Promise<VaultMemory> {
    const memory = new VaultMemory(keys, store)
    // Failing to read is not the same as having nothing: the next change would
    // replace a good memory with an empty one.
    const sealed = await store.load(keys.vaultId)
    if (!sealed) return memory
    try {
      const text = new TextDecoder().decode(await openMemory(keys, sealed))
      const { live, deleted } = JSON.parse(text) as Content
      for (const [id, name, createdMs] of live) memory.#live.set(id, { id, name, createdMs })
      for (const id of deleted) memory.#deleted.add(id)
    } catch {
      // Damaged by this browser: no one else could have written here. The vault
      // itself is not affected, so it must still open.
    }
    return memory
  }

  /** What was known at this moment. Answers to later requests must agree. */
  snapshot(): { live: ReadonlyMap<string, Remembered>; deleted: ReadonlySet<string> } {
    return { live: new Map(this.#live), deleted: new Set(this.#deleted) }
  }

  isDeleted(id: string): boolean {
    return this.#deleted.has(id)
  }

  /** An item that is in the vault. One known to be deleted stays deleted. */
  addLive({ id, name, createdMs }: Remembered): void {
    if (this.#live.has(id) || this.#deleted.has(id)) return
    this.#live.set(id, { id, name, createdMs })
    this.#changed = true
  }

  addDeleted(id: string): void {
    if (this.#deleted.has(id)) return
    this.#live.delete(id)
    this.#deleted.add(id)
    this.#changed = true
  }

  /** Forgets items on request of the user, who accepts what the server says. */
  forget(ids: Iterable<string>): void {
    for (const id of ids) {
      if (this.#live.delete(id) || this.#deleted.delete(id)) this.#changed = true
    }
  }

  /** Writes changes, one after another. A failure only weakens later checks. */
  save(): Promise<void> {
    if (!this.#changed) return this.#saving
    this.#changed = false
    this.#saving = this.#saving.then(() => this.#write()).catch(() => {})
    return this.#saving
  }

  async #write(): Promise<void> {
    const content: Content = {
      live: [...this.#live.values()].map(({ id, name, createdMs }) => [id, name, createdMs]),
      deleted: [...this.#deleted],
    }
    const text = utf8(JSON.stringify(content))
    const padded = new Uint8Array(Math.ceil(text.length / PADDING) * PADDING).fill(0x20)
    padded.set(text)
    await this.store.save(this.keys.vaultId, await sealMemory(this.keys, padded))
  }
}
