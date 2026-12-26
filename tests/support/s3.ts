// An S3 server in memory, for tests only. It checks every signature with an
// implementation of its own, and knows nothing beyond plain PUT, GET, LIST and
// DELETE, so that the app cannot come to rely on more.
import { createHash, createHmac } from 'node:crypto'

export const S3 = {
  url: 'https://storage.test/obscura-objects',
  region: 'test-region-1',
  accessKeyId: 'TESTACCESSKEY',
  secretAccessKey: 'test/secret+key',
}

export interface S3Request {
  method: string
  url: string
  headers: Headers
  body: Buffer
}
type Hook = (request: S3Request) => Promise<Response | undefined>

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
const encode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
const failure = (status: number, code: string) =>
  new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status })

/** What a browser may send and read, as in docs/deploying.md. */
const cors = (origin: string) => ({
  'access-control-allow-origin': origin,
  'access-control-allow-methods': 'GET, PUT, DELETE',
  'access-control-allow-headers': 'authorization, if-none-match, x-amz-content-sha256, x-amz-date',
  vary: 'Origin',
})

export interface FakeS3Options {
  /** Where the bucket is reached. */
  url?: string
  /** The page that may use it from a browser. */
  origin?: string
  /** Entries per page of a listing. */
  page?: number
}

export class FakeS3 {
  readonly url: string
  readonly #origin: string | undefined
  readonly #page: number
  readonly objects = new Map<string, Buffer>()
  readonly requests: S3Request[] = []
  /** Secrets by key ID. Deleting one here is what a provider's dashboard does. */
  readonly keys = new Map([[S3.accessKeyId, S3.secretAccessKey]])
  /** Runs before a request is carried out. A response replaces it. */
  before: Hook = async () => undefined
  /** Runs after it. */
  after: Hook = async () => undefined
  /** Keys that the access key may not delete, as with a restricted one. */
  mayDelete = true

  constructor({ url = S3.url, origin, page = 1000 }: FakeS3Options = {}) {
    this.url = url
    this.#origin = origin
    this.#page = page
  }

  async handle(incoming: {
    method: string
    url: string
    headers: Iterable<[string, string]>
    arrayBuffer(): Promise<ArrayBuffer>
  }): Promise<Response> {
    const request: S3Request = {
      method: incoming.method,
      url: incoming.url,
      headers: new Headers([...incoming.headers]),
      body: Buffer.from(await incoming.arrayBuffer()),
    }
    if (request.method === 'OPTIONS') {
      const allowed = this.#origin && request.headers.get('origin') === this.#origin
      return new Response(null, {
        status: allowed ? 204 : 403,
        headers: allowed ? cors(this.#origin as string) : {},
      })
    }
    this.requests.push(request)
    const refused = this.#authenticate(request)
    const response = refused
      ? failure(...refused)
      : ((await this.before(request)) ?? this.#answer(request))
    const answer = (refused ? undefined : await this.after(request)) ?? response
    if (this.#origin) {
      for (const [name, value] of Object.entries(cors(this.#origin))) {
        answer.headers.set(name, value)
      }
    }
    return answer
  }

  #authenticate({ method, url, headers, body }: S3Request): [number, string] | undefined {
    const { host, pathname, searchParams, origin } = new URL(url)
    if (origin !== new URL(this.url).origin) return [404, 'NoSuchHost']
    const parsed =
      /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=(\w{64})$/.exec(
        headers.get('authorization') ?? '',
      )
    if (!parsed) return [403, 'AccessDenied']
    const [, keyId, day, region, names = '', signature] = parsed as unknown as string[]
    const secret = this.keys.get(keyId as string)
    if (!secret) return [403, 'InvalidAccessKeyId']
    if (region !== S3.region) return [400, 'AuthorizationHeaderMalformed']
    const signed = names.split(';')
    for (const name of ['host', 'x-amz-content-sha256', 'x-amz-date']) {
      if (!signed.includes(name)) return [403, 'AccessDenied']
    }
    const date = headers.get('x-amz-date') ?? ''
    const contentHash = headers.get('x-amz-content-sha256') ?? ''
    const canonical = [
      method,
      pathname.split('/').map(encode).join('/'),
      [...searchParams]
        .map((pair) => pair.map(encode).join('='))
        .sort()
        .join('&'),
      ...signed.map((name) => `${name}:${name === 'host' ? host : headers.get(name)}`),
      '',
      names,
      contentHash,
    ].join('\n')
    const scope = `${day}/${region}/s3/aws4_request`
    const text = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n')
    const key = [region, 's3', 'aws4_request'].reduce<Buffer>(
      (previous, part) => hmac(previous, part as string),
      hmac(`AWS4${secret}`, day as string),
    )
    if (hmac(key, text).toString('hex') !== signature) return [403, 'SignatureDoesNotMatch']
    if (sha256(body) !== contentHash) return [400, 'XAmzContentSHA256Mismatch']
    return undefined
  }

  #answer({ method, url, headers, body }: S3Request): Response {
    const { pathname, searchParams } = new URL(url)
    const bucket = new URL(this.url).pathname
    if (pathname === bucket || pathname === `${bucket}/`) {
      if (method === 'GET' && searchParams.get('list-type') === '2') {
        const prefix = searchParams.get('prefix') ?? ''
        // The token is opaque to clients, and needs escaping in XML and in a URL.
        const after = searchParams.get('continuation-token')?.slice(3) ?? ''
        const keys = [...this.objects.keys()]
          .filter((key) => key.startsWith(prefix) && key > after)
          .sort()
        const page = keys.slice(0, this.#page)
        const contents = page.map(
          (key) =>
            `<Contents><Key>${key}</Key><Size>${this.objects.get(key)?.length}</Size></Contents>`,
        )
        const more = keys.length > page.length
        return new Response(
          `<ListBucketResult><Prefix>${prefix}</Prefix><IsTruncated>${more}</IsTruncated>${contents.join('')}${more ? `<NextContinuationToken>&amp;+=${page.at(-1)}</NextContinuationToken>` : ''}</ListBucketResult>`,
        )
      }
      return failure(501, 'NotImplemented')
    }
    const key = pathname.slice(bucket.length + 1)
    if (method === 'PUT') {
      if (headers.get('if-none-match') === '*' && this.objects.has(key)) {
        return failure(412, 'PreconditionFailed')
      }
      this.objects.set(key, body)
      return new Response(null)
    }
    if (method === 'DELETE') {
      if (!this.mayDelete) return failure(403, 'AccessDenied')
      this.objects.delete(key)
      return new Response(null, { status: 204 })
    }
    if (method !== 'GET') return failure(501, 'NotImplemented')
    const object = this.objects.get(key)
    if (!object) return failure(404, 'NoSuchKey')
    return new Response(Uint8Array.from(object), {
      headers: { 'content-length': `${object.length}` },
    })
  }
}
