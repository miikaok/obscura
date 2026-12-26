// Typed API client with retries. Runs in the vault worker; it only ever sends
// ciphertext, verifiers and random identifiers.
import { type Bytes, toBase64Url } from './bytes'
import { ObscuraError } from './errors'
import type {
  ApiErrorBody,
  AssertionPayload,
  CeremonyResponse,
  ConfirmedChunksResponse,
  CreateUploadRequest,
  EnrollBeginRequest,
  EnrollBeginResponse,
  EnrollFinishRequest,
  PendingUpload,
  RecordEntry,
  RecordsResponse,
  SessionResponse,
  UnlockResponse,
  VaultResponse,
} from './protocol'
import { CHECKSUM_HEADER } from './protocol'

const MAX_ATTEMPTS = 8
const MAX_DELAY_MS = 15_000
const TIMEOUT_MS = 120_000

interface RequestOptions {
  json?: object
  bytes?: Bytes
  headers?: Record<string, string>
  signal?: AbortSignal | undefined
  /** Only for requests that are safe to repeat. */
  retry?: boolean
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>
type FilePart = number | 'manifest' | 'thumbnail'

export class ApiClient {
  #token: string | undefined

  constructor(
    private readonly fetch: Fetch,
    private readonly onSessionEnded: () => void,
    private readonly delay: (ms: number, signal?: AbortSignal) => Promise<void> = waitForNetwork,
  ) {}

  /** Lets the page revoke the session after the worker is gone. */
  get token(): string | undefined {
    return this.#token
  }

  beginEnrollment = (body: EnrollBeginRequest): Promise<EnrollBeginResponse> =>
    this.#json('POST', 'enroll/begin', { json: body })

  async finishEnrollment(body: EnrollFinishRequest): Promise<SessionResponse> {
    return this.#keepToken(await this.#json('POST', 'enroll/finish', { json: body }))
  }

  beginSession = (enrollmentId: string): Promise<CeremonyResponse> =>
    this.#json('POST', 'session/begin', { json: { enrollmentId }, retry: true })

  async finishSession(ceremonyId: string, assertion: AssertionPayload): Promise<SessionResponse> {
    const body = { ceremonyId, assertion }
    return this.#keepToken(await this.#json('POST', 'session/finish', { json: body }))
  }

  /** Never retried: every request costs a PIN attempt. */
  unlock = (pinProof: string): Promise<UnlockResponse> =>
    this.#json('POST', 'unlock', { json: { pinProof } })

  vault = (signal?: AbortSignal): Promise<VaultResponse> =>
    this.#json('GET', 'vault', { retry: true, signal })

  async records(signal?: AbortSignal): Promise<RecordEntry[]> {
    const records: RecordEntry[] = []
    let after: number | null = 0
    while (after !== null) {
      const page: RecordsResponse = await this.#json('GET', `records?after=${after}`, {
        retry: true,
        signal,
      })
      records.push(...page.records)
      after = page.next
    }
    return records
  }

  async uploads(signal?: AbortSignal): Promise<PendingUpload[]> {
    const body = await this.#json<{ uploads: PendingUpload[] }>('GET', 'uploads', {
      retry: true,
      signal,
    })
    return body.uploads
  }

  async createUpload(json: CreateUploadRequest, signal?: AbortSignal): Promise<void> {
    await this.#send('POST', 'uploads', { json, retry: true, signal })
  }

  async confirmedChunks(fileId: string, signal?: AbortSignal): Promise<Map<number, string>> {
    const chunks = new Map<number, string>()
    let cursor: string | null = ''
    while (cursor !== null) {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      const page: ConfirmedChunksResponse = await this.#json(
        'GET',
        `uploads/${fileId}/chunks${query}`,
        { retry: true, signal },
      )
      for (const [index, checksum] of page.chunks) chunks.set(index, checksum)
      cursor = page.cursor
    }
    return chunks
  }

  async putPart(
    fileId: string,
    part: FilePart,
    bytes: Bytes,
    checksum: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#send('PUT', `uploads/${fileId}/parts/${part}`, {
      bytes,
      headers: { [CHECKSUM_HEADER]: toBase64Url(checksum) },
      retry: true,
      signal,
    })
  }

  async publish(fileId: string, record: string, signal?: AbortSignal): Promise<void> {
    const path = `uploads/${fileId}/publish`
    await this.#send('POST', path, { json: { record }, retry: true, signal })
  }

  async getPart(fileId: string, part: FilePart, signal?: AbortSignal): Promise<Bytes> {
    const path = `files/${fileId}/parts/${part}`
    return this.#attempt(true, signal, async () => {
      const response = await this.#once('GET', path, { signal })
      return new Uint8Array(await response.arrayBuffer())
    })
  }

  async cancelUpload(fileId: string): Promise<void> {
    await this.#send('DELETE', `uploads/${fileId}`, { retry: true })
  }

  async deleteFile(fileId: string, signal?: AbortSignal): Promise<void> {
    await this.#send('DELETE', `files/${fileId}`, { signal })
  }

  #keepToken(session: SessionResponse): SessionResponse {
    this.#token = session.token
    return session
  }

  async #json<T>(method: string, path: string, options: RequestOptions): Promise<T> {
    return this.#attempt(options.retry === true, options.signal, async () => {
      const response = await this.#once(method, path, options)
      return (await response.json()) as T
    })
  }

  async #send(method: string, path: string, options: RequestOptions): Promise<void> {
    await this.#attempt(options.retry === true, options.signal, () =>
      this.#once(method, path, options),
    )
  }

  async #attempt<T>(retry: boolean, signal: AbortSignal | undefined, run: () => Promise<T>) {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted()
      try {
        return await run()
      } catch (error) {
        signal?.throwIfAborted()
        const transient =
          !(error instanceof ObscuraError) ||
          error.code === 'internal' ||
          error.code === 'rate_limited' ||
          error.code === 'checksum_mismatch'
        if (!transient) throw error
        if (!retry || attempt >= MAX_ATTEMPTS) {
          throw error instanceof ObscuraError ? error : new ObscuraError('offline')
        }
        const backoff = Math.min(500 * 2 ** (attempt - 1), MAX_DELAY_MS)
        await this.delay(backoff * (0.5 + Math.random() / 2), signal)
      }
    }
  }

  async #once(method: string, path: string, options: RequestOptions): Promise<Response> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const body = options.bytes ?? (options.json ? JSON.stringify(options.json) : undefined)
    const response = await this.fetch(`/api/${path}`, {
      method,
      headers: {
        ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {}),
        ...(options.json ? { 'content-type': 'application/json' } : {}),
        ...(options.bytes ? { 'content-type': 'application/octet-stream' } : {}),
        ...options.headers,
      },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      ...(body === undefined ? {} : { body }),
    })
    if (response.ok) return response
    const problem = (await response.json().catch(() => null)) as ApiErrorBody | null
    if (response.status === 401 && problem?.error === 'unauthorized') this.onSessionEnded()
    if (!problem) throw new ObscuraError('internal')
    throw new ObscuraError(problem.error, problem.attempts)
  }
}

/** Waits out the backoff, but wakes at once when the connection returns. */
function waitForNetwork(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      removeEventListener('online', finish)
      signal?.removeEventListener('abort', finish)
      if (signal?.aborted) reject(signal.reason)
      else resolve()
    }
    const timer = setTimeout(finish, ms)
    addEventListener('online', finish)
    signal?.addEventListener('abort', finish)
  })
}
