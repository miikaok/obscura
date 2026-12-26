// The storage: a bucket at any provider that speaks the S3 protocol. The vault
// worker talks to it directly, and it only ever sees ciphertext under random
// names. Four plain operations and no provider's extras, so that any will do.
import { AwsClient } from 'aws4fetch'
import { type Bytes, sha256, toHex } from './bytes'
import { type ErrorCode, ObscuraError } from './errors'

export interface StorageAccess {
  /** Address of the bucket, such as `https://s3.example.com/my-bucket`. */
  url: string
  /** Empty: worked out from the address, else `us-east-1`. */
  region: string
  accessKeyId: string
  secretAccessKey: string
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>
export type Delay = (ms: number, signal?: AbortSignal) => Promise<void>

export interface BucketOptions {
  /** False while someone waits at a form: a first failure is shown at once. */
  retry?: boolean
  delay?: Delay | undefined
}

interface PutOptions {
  /** SHA-256 of the body, if it is known already. */
  hash?: Bytes
  /** Fail with `conflict` if there is an object of this name. */
  onlyNew?: boolean
  signal?: AbortSignal | undefined
}

const MAX_ATTEMPTS = 8
const MAX_DELAY_MS = 15_000
const TIMEOUT_MS = 120_000
/** A slow connection gets up to this many times as long. */
const MAX_PATIENCE = 8
const NOTHING = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const TRANSIENT: ErrorCode[] = ['internal', 'rate_limited', 'checksum_mismatch']

export class Bucket {
  readonly #url: string
  readonly #aws: AwsClient
  readonly #retry: boolean
  readonly #delay: Delay
  #patience = 1

  constructor(
    private readonly fetch: Fetch,
    { url, region, accessKeyId, secretAccessKey }: StorageAccess,
    { retry = true, delay = waitForNetwork }: BucketOptions = {},
  ) {
    this.#url = bucketAddress(url)
    this.#aws = new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3', retries: 0 })
    this.#retry = retry
    this.#delay = delay
  }

  async put(key: string, body: Bytes, options: PutOptions = {}): Promise<void> {
    // Signed along with the request, so the provider refuses any other body.
    const hash = toHex(options.hash ?? (await sha256(body)))
    const headers = options.onlyNew ? { 'if-none-match': '*' } : undefined
    await this.#attempt(options.signal, async () => {
      const response = await this.#once('PUT', `/${key}`, {
        hash,
        body,
        headers,
        signal: options.signal,
      })
      await response.body?.cancel()
    })
  }

  get(key: string, signal?: AbortSignal): Promise<Bytes> {
    return this.#attempt(signal, async () => {
      const response = await this.#once('GET', `/${key}`, { signal })
      return new Uint8Array(await response.arrayBuffer())
    })
  }

  /** Every object whose name starts with `prefix`, with its size. */
  async list(prefix: string, signal?: AbortSignal): Promise<Map<string, number>> {
    const found = new Map<string, number>()
    for (let token: string | undefined; ; ) {
      const query = new URLSearchParams({ 'list-type': '2', prefix })
      if (token) query.set('continuation-token', token)
      const page = await this.#attempt(signal, async () =>
        // Taken for complete, half a list would look like missing files.
        completeList(await (await this.#once('GET', `?${query}`, { signal })).text(), token),
      )
      for (const [, entry = ''] of page.matchAll(/<Contents>(.*?)<\/Contents>/gs)) {
        const key = tag(entry, 'Key')
        const size = Number(tag(entry, 'Size'))
        if (key?.startsWith(prefix) && Number.isSafeInteger(size)) found.set(key, size)
      }
      token = nextToken(page)
      if (!token) return found
    }
  }

  /** Succeeds as well when there is nothing to remove. */
  async remove(key: string): Promise<void> {
    await this.#attempt(undefined, async () => {
      try {
        const response = await this.#once('DELETE', `/${key}`, {})
        await response.body?.cancel()
      } catch (error) {
        if (!(error instanceof ObscuraError && error.code === 'not_found')) throw error
      }
    })
  }

  async #attempt<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted()
      try {
        return await run()
      } catch (error) {
        signal?.throwIfAborted()
        const known = error instanceof ObscuraError
        // Else every part would run into the same limit, again and again.
        if (error instanceof DOMException && error.name === 'TimeoutError') {
          this.#patience = Math.min(2 * this.#patience, MAX_PATIENCE)
        }
        if (known && !TRANSIENT.includes(error.code)) throw error
        if (!this.#retry || attempt >= MAX_ATTEMPTS) {
          throw known ? error : new ObscuraError('offline')
        }
        const backoff = Math.min(500 * 2 ** (attempt - 1), MAX_DELAY_MS)
        await this.#delay(backoff * (0.5 + Math.random() / 2), signal)
      }
    }
  }

  async #once(
    method: string,
    path: string,
    options: {
      hash?: string
      body?: Bytes
      headers?: Record<string, string> | undefined
      signal?: AbortSignal | undefined
    },
  ): Promise<Response> {
    const address = this.#url + path
    const { headers } = await this.#aws.sign(address, {
      method,
      headers: { ...options.headers, 'x-amz-content-sha256': options.hash ?? NOTHING },
    })
    const timeout = AbortSignal.timeout(TIMEOUT_MS * this.#patience)
    const response = await this.fetch(address, {
      method,
      headers,
      ...(options.body ? { body: options.body } : {}),
      cache: 'no-store',
      credentials: 'omit',
      // A redirect would hand the signed request to an address nobody chose.
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    })
    if (response.ok) return response
    const reason = tag((await response.text().catch(() => '')).slice(0, 4000), 'Code')
    throw new ObscuraError(meaning(response.status, reason), undefined, reason)
  }
}

/** Refuses everything but the plain address of a bucket. */
export function bucketAddress(address: string): string {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw new ObscuraError('storage_unreachable', undefined, 'address')
  }
  const local = url.protocol === 'http:' && url.hostname === 'localhost'
  const plain = !url.username && !url.password && !url.search && !url.hash
  if (!plain || (url.protocol !== 'https:' && !local)) {
    throw new ObscuraError('storage_unreachable', undefined, 'address')
  }
  return url.href.replace(/\/+$/, '')
}

function meaning(status: number, reason: string | undefined): ErrorCode {
  if (reason === 'RequestTimeTooSkewed') return 'clock_wrong'
  if (reason === 'XAmzContentSHA256Mismatch' || reason === 'BadDigest') return 'checksum_mismatch'
  if (status === 507 || /Quota|StorageFull|StorageCap/i.test(reason ?? '')) return 'storage_full'
  if (status === 404 && reason !== 'NoSuchBucket') return 'not_found'
  if (status === 412) return 'conflict'
  if (status === 429 || status === 503) return 'rate_limited'
  if (status === 501) return 'unexpected'
  // Two writers at once, or a request that got lost on the way.
  if (status >= 500 || status === 408 || status === 409) return 'internal'
  return 'storage_rejected'
}

const nextToken = (page: string) =>
  tag(page, 'IsTruncated') === 'true' ? tag(page, 'NextContinuationToken') : undefined

function completeList(page: string, token: string | undefined): string {
  const more = tag(page, 'IsTruncated') === 'true'
  const next = nextToken(page)
  if (!page.includes('<ListBucketResult') || (more && (!next || next === token))) {
    throw new ObscuraError('internal', undefined, 'incomplete list')
  }
  return page
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function tag(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]*)</${name}>`)
    .exec(xml)?.[1]
    ?.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, entity: string) => {
      if (!entity.startsWith('#')) return ENTITIES[entity] ?? whole
      const code = /^#x/i.test(entity)
        ? Number.parseInt(entity.slice(2), 16)
        : Number(entity.slice(1))
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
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
