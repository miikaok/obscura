// What this device remembers about the vault, to notice when the storage leaves
// out files or brings back deleted ones. Kept encrypted under the vault key, so
// the storage can neither read nor imitate it.
import { type Bytes, utf8 } from './bytes'
import { openMemory, sealMemory, type VaultKeys } from './keys'

export interface MemoryStore {
  load(vaultId: Bytes): Promise<Bytes | undefined>
  /** Replaces it with what `change` makes of it. Other windows wait. */
  update(vaultId: Bytes, change: (before: Bytes | undefined) => Promise<Bytes>): Promise<void>
  remove(vaultId: Bytes): Promise<void>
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

class State {
  readonly live = new Map<string, Remembered>()
  readonly deleted = new Set<string>()

  static read(plain: Bytes): State {
    const state = new State()
    const { live, deleted } = JSON.parse(new TextDecoder().decode(plain)) as Content
    for (const [id, name, createdMs] of live) state.live.set(id, { id, name, createdMs })
    for (const id of deleted) state.deleted.add(id)
    return state
  }

  write(): Bytes {
    const content: Content = {
      live: [...this.live.values()].map(({ id, name, createdMs }) => [id, name, createdMs]),
      deleted: [...this.deleted],
    }
    const text = utf8(JSON.stringify(content))
    const padded = new Uint8Array(Math.ceil(text.length / PADDING) * PADDING).fill(0x20)
    padded.set(text)
    return padded
  }
}

type Change = (state: State) => void

export class VaultMemory {
  #state = new State()
  /** Not written yet. Kept apart, because other windows make changes as well. */
  #changes: Change[] = []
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
    memory.#state = (await memory.#read(sealed)) ?? memory.#state
    return memory
  }

  async #read(sealed: Bytes | undefined): Promise<State | undefined> {
    if (!sealed) return undefined
    try {
      return State.read(await openMemory(this.keys, sealed))
    } catch {
      // Damaged by this browser: no one else could have written here. The vault
      // itself is not affected, so it must still open.
      return undefined
    }
  }

  /** What was known at this moment. Answers to later requests must agree. */
  snapshot(): { live: ReadonlyMap<string, Remembered>; deleted: ReadonlySet<string> } {
    return { live: new Map(this.#state.live), deleted: new Set(this.#state.deleted) }
  }

  isLive(id: string): boolean {
    return this.#state.live.has(id)
  }

  isDeleted(id: string): boolean {
    return this.#state.deleted.has(id)
  }

  /** An item that is in the vault. One known to be deleted stays deleted. */
  addLive({ id, name, createdMs }: Remembered): void {
    if (this.isLive(id) || this.isDeleted(id)) return
    this.#change(({ live, deleted }) => {
      if (!deleted.has(id)) live.set(id, { id, name, createdMs })
    })
  }

  addDeleted(id: string): void {
    if (this.isDeleted(id)) return
    this.#change(({ live, deleted }) => {
      live.delete(id)
      deleted.add(id)
    })
  }

  /** Forgets items on request of the user, who accepts what the storage says. */
  forget(ids: Iterable<string>): void {
    for (const id of ids) {
      if (!this.isLive(id) && !this.isDeleted(id)) continue
      this.#change(({ live, deleted }) => {
        live.delete(id)
        deleted.delete(id)
      })
    }
  }

  #change(change: Change): void {
    change(this.#state)
    this.#changes.push(change)
  }

  /** Takes in what other windows have written. A failure leaves it as it was. */
  reload(): Promise<void> {
    this.#saving = this.#saving
      .then(async () => {
        const stored = await this.#read(await this.store.load(this.keys.vaultId))
        if (!stored) return
        for (const change of this.#changes) change(stored)
        this.#state = stored
      })
      .catch(() => {})
    return this.#saving
  }

  /** Writes changes, one after another. A failure only weakens later checks. */
  save(): Promise<void> {
    this.#saving = this.#saving.then(() => this.#write()).catch(() => {})
    return this.#saving
  }

  async #write(): Promise<void> {
    const count = this.#changes.length
    if (!count) return
    await this.store.update(this.keys.vaultId, async (sealed) => {
      const stored = await this.#read(sealed)
      // Since this window last looked, another one may have added something.
      if (stored) {
        for (const change of this.#changes) change(stored)
        this.#state = stored
      }
      return sealMemory(this.keys, this.#state.write())
    })
    this.#changes.splice(0, count)
  }
}
