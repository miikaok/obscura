// A simulated iPhone: real engine, real API, software passkey, in-memory store.
import { argon2Sync, randomBytes } from 'node:crypto'
import { type Api, ORIGIN, SETUP_CODE } from '../../../apps/api/tests/harness'
import {
  createSoftAuthenticator,
  type SoftAuthenticator,
} from '../../../tests/support/authenticator'
import { type Bytes, toBase64Url } from '../src/bytes'
import { type EngineEvent, type EnrollmentOffer, VaultEngine } from '../src/engine'
import type { Enrollment, EnrollmentStore } from '../src/store'

export const CHUNK = 64 * 1024
/** Long enough that its digits do not turn up by chance in ciphertext or timestamps. */
export const WIDTH = 403_291_857

export interface Exchange {
  method: string
  url: string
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

export class Device {
  stored: Enrollment | undefined
  readonly traffic: Exchange[] = []
  readonly events: EngineEvent[] = []
  intercept: Interceptor = (_, forward) => forward()
  engine: VaultEngine

  constructor(
    private readonly api: Api,
    readonly passkey: SoftAuthenticator = createSoftAuthenticator(),
  ) {
    this.engine = this.#newEngine()
  }

  #store: EnrollmentStore = {
    load: async () => this.stored,
    save: async (enrollment) => {
      this.stored = enrollment
    },
    clear: async () => {
      this.stored = undefined
    },
  }

  #newEngine(): VaultEngine {
    return new VaultEngine(
      {
        fetch: (url, init) => this.#fetch(url, init),
        store: this.#store,
        // OpenSSL instead of the WASM core, and cheap: these tests are not about cost.
        stretchPin: async (pin, salt) => cheapPinKey(pin, salt),
        delay: async () => {},
        chunkSize: CHUNK,
      },
      (event) => this.events.push(event),
    )
  }

  async #fetch(url: string, init: RequestInit): Promise<Response> {
    const body = init.body ? Buffer.from(init.body as Uint8Array | string) : Buffer.alloc(0)
    const headers = new Headers(init.headers)
    const exchange = {
      method: init.method ?? 'GET',
      url,
      headers: JSON.stringify([...headers]),
      body,
    }
    this.traffic.push(exchange)
    init.signal?.throwIfAborted()
    return this.intercept(exchange, async () => {
      const response = await this.api.mf.dispatchFetch(`${ORIGIN}${url}`, {
        method: exchange.method,
        headers: {
          ...Object.fromEntries(headers),
          ...(body.length ? { 'content-length': `${body.length}` } : {}),
        },
        ...(body.length ? { body } : {}),
      })
      init.signal?.throwIfAborted()
      return response as unknown as Response
    })
  }

  async #enroll(offer: EnrollmentOffer, pin: string, revokeOthers: boolean) {
    await this.engine.stretchPin(digits(pin))
    const created = await this.passkey.create(
      {
        challenge: offer.challenge,
        rp: { name: 'Obscura', id: 'vault.test' },
        user: { id: randomBytes(16), name: 'v', displayName: 'v' },
        pubKeyCredParams: [],
      },
      ORIGIN,
    )
    await this.engine.finishEnrollment({
      registration: {
        id: created.id,
        clientDataJSON: toBase64Url(created.response.clientDataJSON),
        attestationObject: toBase64Url(created.response.attestationObject as ArrayBuffer),
      },
      prf: await this.#prf(Uint8Array.from(Buffer.from(created.id, 'base64url')), offer.prfSalt),
      revokeOthers,
    })
  }

  async #prf(credentialId: Bytes, salt: Bytes): Promise<Bytes> {
    const { prf } = await this.sign(credentialId, salt, new Uint8Array(32))
    return prf
  }

  async sign(credentialId: Bytes, salt: Bytes, challenge: Bytes) {
    const credential = await this.passkey.get(
      {
        challenge,
        allowCredentials: [{ type: 'public-key', id: credentialId }],
        extensions: { prf: { eval: { first: salt } } },
      },
      ORIGIN,
    )
    const first = credential.getClientExtensionResults().prf?.results?.first as ArrayBuffer
    return {
      prf: new Uint8Array(first),
      assertion: {
        id: credential.id,
        clientDataJSON: toBase64Url(credential.response.clientDataJSON),
        authenticatorData: toBase64Url(credential.response.authenticatorData as ArrayBuffer),
        signature: toBase64Url(credential.response.signature as ArrayBuffer),
      },
    }
  }

  async create(pin: string): Promise<string> {
    const offer = await this.engine.beginCreate(SETUP_CODE)
    await this.#enroll(offer, pin, false)
    return offer.recoveryPhrase as string
  }

  async recover(phrase: string, pin: string, revokeOthers = false): Promise<void> {
    await this.#enroll(await this.engine.beginRecover(phrase), pin, revokeOthers)
  }

  /** Terminating the worker loses everything but the stored enrollment. */
  lock(): void {
    this.engine = this.#newEngine()
  }

  async unlock(pin: string, tamper: (prf: Bytes) => Bytes = (prf) => prf): Promise<void> {
    const offer = await this.engine.beginUnlock()
    await this.engine.stretchPin(digits(pin))
    const { assertion, prf } = await this.sign(offer.credentialId, offer.prfSalt, offer.challenge)
    await this.engine.unlock({ assertion, prf: tamper(prf) })
  }

  async import(
    data: Uint8Array,
    name = 'IMG_0001.HEIC',
    mime = 'image/heic',
    signal?: AbortSignal,
  ) {
    const media = { width: WIDTH, height: 3024, durationMs: 0 }
    const file = new Blob([data as Bytes], { type: mime })
    const source = { file, name, mime, createdMs: 1_766_000_000_000, ...media }
    const { fileId } = await this.engine.createImport(source)
    return this.engine.transfer(
      fileId,
      { ...media, thumbnail: Uint8Array.from(THUMBNAIL).buffer },
      signal,
    )
  }

  async read(fileId: string): Promise<Buffer> {
    return Buffer.from(await (await this.engine.readFile(fileId)).blob.arrayBuffer())
  }
}

export const THUMBNAIL = Buffer.from('fake-jpeg-thumbnail-plaintext-marker')
export const digits = (pin: string): Bytes => new TextEncoder().encode(pin)
