// An S3 server in memory, for tests only. It checks every signature with an
// implementation of its own, and knows nothing beyond plain PUT, GET, LIST and
// multi-object DELETE, so that the app cannot come to rely on more.
import { createHash, createHmac } from 'node:crypto'

export const S3 = {
  url: 'https://storage.test/obscura-objects',
  region: 'test-region-1',
  accessKeyId: 'TESTACCESSKEY',
  secretAccessKey: 'test/secret+key',
}
const PAGE = 1000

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

export class FakeS3 {
  readonly objects = new Map<string, Buffer>()
  readonly requests: S3Request[] = []
  /** Runs before a request is carried out. A response replaces it. */
  before: Hook = async () => undefined
  /** Runs after it. */
  after: Hook = async () => undefined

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
    this.requests.push(request)
    const refused = this.#authenticate(request)
    if (refused) return failure(...refused)
    const response = (await this.before(request)) ?? this.#answer(request)
    return (await this.after(request)) ?? response
  }

  #authenticate({ method, url, headers, body }: S3Request): [number, string] | undefined {
    const { host, pathname, searchParams, origin } = new URL(url)
    if (origin !== new URL(S3.url).origin) return [404, 'NoSuchHost']
    const parsed =
      /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=(\w{64})$/.exec(
        headers.get('authorization') ?? '',
      )
    if (!parsed) return [403, 'AccessDenied']
    const [, keyId, day, region, names = '', signature] = parsed as unknown as string[]
    if (keyId !== S3.accessKeyId) return [403, 'InvalidAccessKeyId']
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
      hmac(`AWS4${S3.secretAccessKey}`, day as string),
    )
    if (hmac(key, text).toString('hex') !== signature) return [403, 'SignatureDoesNotMatch']
    if (sha256(body) !== contentHash) return [400, 'XAmzContentSHA256Mismatch']
    return undefined
  }

  #answer({ method, url, headers, body }: S3Request): Response {
    const { pathname, searchParams } = new URL(url)
    const bucket = new URL(S3.url).pathname
    if (pathname === bucket || pathname === `${bucket}/`) {
      if (method === 'GET' && searchParams.get('list-type') === '2') {
        const prefix = searchParams.get('prefix') ?? ''
        const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort()
        const contents = keys.slice(0, PAGE).map((key) => `<Contents><Key>${key}</Key></Contents>`)
        return new Response(
          `<ListBucketResult><Prefix>${prefix}</Prefix><IsTruncated>${keys.length > PAGE}</IsTruncated>${contents.join('')}</ListBucketResult>`,
        )
      }
      if (method === 'POST' && searchParams.has('delete')) {
        const md5 = createHash('md5').update(body).digest('base64')
        if (headers.get('content-md5') !== md5) return failure(400, 'InvalidDigest')
        for (const [, key = ''] of body.toString().matchAll(/<Key>([^<]*)<\/Key>/g)) {
          this.objects.delete(key)
        }
        return new Response('<DeleteResult/>')
      }
      return failure(501, 'NotImplemented')
    }
    const key = pathname.slice(bucket.length + 1)
    if (method === 'PUT') {
      this.objects.set(key, body)
      return new Response(null)
    }
    if (method !== 'GET') return failure(501, 'NotImplemented')
    const object = this.objects.get(key)
    if (!object) return failure(404, 'NoSuchKey')
    return new Response(Uint8Array.from(object), {
      headers: { 'content-length': `${object.length}` },
    })
  }
}
