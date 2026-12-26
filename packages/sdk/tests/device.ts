// A simulated iPhone: real engine, a storage in memory that checks signatures,
// software passkey, in-memory browser stores.
import { argon2Sync, randomBytes } from 'node:crypto'
import { expect } from 'vitest'
import {
  createSoftAuthenticator,
  type SoftAuthenticator,
} from '../../../tests/support/authenticator'
import { type FakeS3, S3 } from '../../../tests/support/s3'
import { type Attempts, admit } from '../src/attempts'
import type { Bytes } from '../src/bytes'
import {
  type EngineEvent,
  type EnrollmentOffer,
  type StorageSettings,
  VaultEngine,
} from '../src/engine'
import { ObscuraError } from '../src/errors'
import type { PartName } from '../src/layout'
import type { MemoryStore } from '../src/memory'
import type { Outbox, OutboxEntry } from '../src/outbox'
import type { Enrollment, EnrollmentStore, RecordCache } from '../src/store'

export const CHUNK = 64 * 1024
export const ORIGIN = 'https://vault.test'
/** Long enough that its digits do not turn up by chance in ciphertext or timestamps. */
export const WIDTH = 403_291_857

export interface Exchange {
  method: string
  /** Path and query after the address of the bucket. */
  path: string
  headers: string
  body: Buffer
}
export type Interceptor = (
  exchange: Exchange,
  forward: () => Promise<Response>,
) => Promise<Response>

export const cheapPinKey = (pin: Uint8Array, salt: Uint8Array): Bytes =>
  Uint8Array.from(
    argon2Sync('argon2id', {
      message: pin,
      nonce: salt,
      parallelism: 1,
      tagLength: 32,
      memory: 1024,
      passes: 1,
    }),
  )

/** Like the browser's outbox, including that entries are copies. */
export class FakeOutbox implements Outbox {
  readonly list = new Map<string, OutboxEntry>()
  readonly parts = new Map<string, Bytes>()
  readonly claims = new Map<string, Promise<unknown>>()
  free = Number.POSITIVE_INFINITY

  entries = async () => [...this.list.values()].map((entry) => structuredClone(entry))
  add = async (entry: OutboxEntry) => {
    this.list.set(entry.fileId, structuredClone(entry))
  }
  update = async (entry: OutboxEntry) => {
    if (!this.list.has(entry.fileId)) throw new ObscuraError('not_found')
    await this.add(entry)
  }
  claim = async <T>(fileId: string, _: AbortSignal, run: () => Promise<T>): Promise<T> => {
    const before = this.claims.get(fileId)
    const task = (async () => {
      await before?.catch(() => {})
      return run()
    })()
    this.claims.set(fileId, task)
    return task
  }
  remove = async (fileId: string, condition: (entry: OutboxEntry) => boolean = () => true) => {
    const entry = this.list.get(fileId)
    if (!entry || !condition(entry)) return false
    this.list.delete(fileId)
    for (const key of [...this.parts.keys()]) {
      if (key.startsWith(`${fileId}/`)) this.parts.delete(key)
    }
    return true
  }
  write = async (fileId: string, name: PartName, part: Bytes) => {
    if (this.list.has(fileId)) this.parts.set(`${fileId}/${name}`, part.slice())
  }
  read = async (fileId: string, name: PartName) => this.parts.get(`${fileId}/${name}`)?.slice()
  freeBytes = async () => this.free
}

export class Device {
  stored: Enrollment | undefined
  attempts: Attempts | undefined
  memory: Bytes | undefined
  memoryFails = false
  #updating: Promise<void> = Promise.resolve()
  settings: StorageSettings = { ...S3, capBytes: null }
  readonly records = new Map<string, Bytes>()
  readonly outbox = new FakeOutbox()
  readonly traffic: Exchange[] = []
  readonly events: EngineEvent[] = []
  intercept: Interceptor = (_, forward) => forward()
  engine: VaultEngine

  constructor(
    private readonly storage: FakeS3,
    readonly passkey: SoftAuthenticator = createSoftAuthenticator(),
  ) {
    this.engine = this.#newEngine()
  }

  #store: EnrollmentStore = {
    load: async () => this.stored,
    save: async (enrollment) => {
      this.stored = enrollment
      this.attempts = undefined
    },
    replaceStorage: async (enrollmentId, storage) => {
      if (!this.stored || !Buffer.from(this.stored.enrollmentId).equals(enrollmentId)) return false
      this.stored = { ...this.stored, storage }
      return true
    },
    clear: async () => {
      this.stored = undefined
      this.attempts = undefined
    },
    countAttempt: async (now) => {
      const admission = admit(this.attempts, now)
      this.attempts = admission.attempts
      return admission
    },
    resetAttempts: async () => {
      this.attempts = undefined
    },
  }

  #memory: MemoryStore = {
    load: async () => {
      if (this.memoryFails) throw new DOMException('Connection lost', 'UnknownError')
      return this.memory
    },
    update: async (_, change) => {
      const before = this.#updating
      this.#updating = (async () => {
        await before.catch(() => {})
        this.memory = await change(this.memory)
      })()
      return this.#updating
    },
  }

  #records: RecordCache = {
    load: async () => new Map(this.records),
    update: async (_, added, dropped) => {
      for (const id of dropped) this.records.delete(id)
      for (const [id, record] of added) this.records.set(id, record)
    },
  }

  #newEngine(): VaultEngine {
    return new VaultEngine(
      {
        fetch: (url, init) => this.#fetch(url, init),
        store: this.#store,
        memory: this.#memory,
        records: this.#records,
        outbox: this.outbox,
        // OpenSSL instead of the WASM core, and cheap: these tests are not about cost.
        stretchPin: async (pin, salt) => cheapPinKey(pin, salt),
        delay: async () => {},
        chunkSize: CHUNK,
      },
      (event) => this.events.push(event),
    )
  }

  async #fetch(url: string, init: RequestInit): Promise<Response> {
    const body = init.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0)
    const headers = new Headers(init.headers)
    const exchange = {
      method: init.method ?? 'GET',
      path: url.slice(S3.url.length + (url[S3.url.length] === '/' ? 1 : 0)),
      headers: JSON.stringify([...headers]),
      body,
    }
    this.traffic.push(exchange)
    init.signal?.throwIfAborted()
    return this.intercept(exchange, async () => {
      const { method } = exchange
      const arrayBuffer = async () => Uint8Array.from(body).buffer
      const response = await this.storage.handle({ method, url, headers, arrayBuffer })
      init.signal?.throwIfAborted()
      return response
    })
  }

  async #enroll(offer: EnrollmentOffer, pin: string) {
    await this.engine.stretchPin(digits(pin))
    const created = await this.passkey.create(
      {
        challenge: new Uint8Array(32),
        rp: { name: 'Obscura', id: 'vault.test' },
        user: { id: randomBytes(16), name: 'v', displayName: 'v' },
        pubKeyCredParams: [],
      },
      ORIGIN,
    )
    const credentialId = Uint8Array.from(Buffer.from(created.id, 'base64url'))
    const prf = await this.prf(credentialId, offer.prfSalt)
    await this.engine.finishEnrollment({ credentialId, syncable: true, prf })
  }

  async prf(credentialId: Bytes, salt: Bytes): Promise<Bytes> {
    const credential = await this.passkey.get(
      {
        challenge: new Uint8Array(32),
        allowCredentials: [{ type: 'public-key', id: credentialId }],
        extensions: { prf: { eval: { first: salt } } },
      },
      ORIGIN,
    )
    return new Uint8Array(credential.getClientExtensionResults().prf?.results?.first as ArrayBuffer)
  }

  async create(pin: string): Promise<string> {
    const offer = await this.engine.beginCreate(this.settings)
    await this.#enroll(offer, pin)
    return offer.recoveryPhrase as string
  }

  async recover(phrase: string, pin: string): Promise<void> {
    await this.#enroll(await this.engine.beginRecover(this.settings, phrase), pin)
  }

  /** Terminating the worker loses everything but what the browser stores. */
  lock(): void {
    this.engine = this.#newEngine()
  }

  async unlock(pin: string, tamper: (prf: Bytes) => Bytes = (prf) => prf) {
    const offer = await this.engine.beginUnlock()
    await this.engine.stretchPin(digits(pin))
    return this.engine.unlock({ prf: tamper(await this.prf(offer.credentialId, offer.prfSalt)) })
  }

  async import(
    data: Uint8Array,
    name = 'IMG_0001.HEIC',
    mime = 'image/heic',
    signal?: AbortSignal,
  ) {
    const item = await this.seal(data, name, mime)
    expect(await this.engine.upload(item.fileId, signal)).toBe(true)
    return item
  }

  /** The first half of an import: encrypted, but only on this device. */
  async seal(data: Uint8Array, name = 'IMG_0001.HEIC', mime = 'image/heic') {
    const file = new Blob([data as Bytes], { type: mime })
    const source = { file, name, mime, createdMs: 1_766_000_000_000 }
    const thumbnail = Uint8Array.from(THUMBNAIL).buffer
    const details = { width: WIDTH, height: 3024, durationMs: 0, thumbnail }
    return this.engine.seal(await this.engine.createImport(source), details)
  }

  async read(fileId: string): Promise<Buffer> {
    return Buffer.from(await (await this.engine.readFile(fileId)).blob.arrayBuffer())
  }
}

export const THUMBNAIL = Buffer.from('fake-jpeg-thumbnail-plaintext-marker')
export const digits = (pin: string): Bytes => new TextEncoder().encode(pin)
