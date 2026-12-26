// Where encrypted objects live: the R2 bucket of this deployment, or a bucket
// at any provider that speaks the S3 protocol. Whoever holds the bucket gets
// ciphertext under random keys that are never stored in it.
import { AwsClient } from 'aws4fetch'
import type { Env } from './env'

export interface ObjectStore {
  /** Fails with `ChecksumMismatch` if other bytes arrived than announced. */
  put(key: string, body: Body, sha256: Uint8Array<ArrayBuffer>): Promise<void>
  get(key: string): Promise<{ body: ReadableStream; size: number } | undefined>
  /** Some of the keys with this prefix, and all of them if there are few. */
  list(prefix: string): Promise<string[]>
  remove(keys: string[]): Promise<void>
}
type Body = ReadableStream | Uint8Array<ArrayBuffer>

export class ChecksumMismatch extends Error {}

export function objectStore(env: Env): ObjectStore {
  if (env.STORAGE_URL) {
    return s3Store({
      url: env.STORAGE_URL,
      region: env.STORAGE_REGION ?? '',
      accessKeyId: env.STORAGE_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY ?? '',
    })
  }
  if (!env.VAULT) throw new Error('No storage is configured')
  return r2Store(env.VAULT)
}

function r2Store(bucket: R2Bucket): ObjectStore {
  return {
    async put(key, body, sha256) {
      try {
        await bucket.put(key, body, { sha256 })
      } catch (error) {
        if (/checksum|sha-?256/i.test(String(error))) throw new ChecksumMismatch()
        throw error
      }
    },
    async get(key) {
      const object = await bucket.get(key)
      return object ? { body: object.body, size: object.size } : undefined
    },
    list: async (prefix) => (await bucket.list({ prefix })).objects.map(({ key }) => key),
    remove: (keys) => bucket.delete(keys),
  }
}

export interface S3Config {
  /** HTTPS address of the bucket, such as `https://s3.example.com/my-bucket`. */
  url: string
  /** Empty: worked out from the address, else `us-east-1`. */
  region: string
  accessKeyId: string
  secretAccessKey: string
}

/** Uses four plain operations and no provider's extras, so that any will do. */
export function s3Store(config: S3Config): ObjectStore {
  const base = new URL(config.url)
  if (base.protocol !== 'https:' || base.username || base.search || base.hash) {
    throw new Error('STORAGE_URL has to be a plain https:// address of a bucket')
  }
  const bucket = base.href.replace(/\/+$/, '')
  const { accessKeyId, secretAccessKey } = config
  // Repeating is up to the client. A streamed body cannot be sent twice anyway.
  const aws = new AwsClient({
    accessKeyId,
    secretAccessKey,
    region: config.region,
    service: 's3',
    retries: 0,
  })

  /** `hash` is signed, so the provider refuses any other body. */
  async function send(
    method: string,
    address: string,
    hash: Uint8Array,
    body?: Body,
    md5?: string,
  ) {
    const request = await aws.sign(address, {
      method,
      headers: {
        'x-amz-content-sha256': hex(hash),
        ...(md5 ? { 'content-md5': md5, 'content-type': 'application/xml' } : {}),
      },
    })
    return fetch(address, {
      method,
      headers: request.headers,
      ...(body ? { body } : {}),
      cache: 'no-store',
      // A redirect would hand the signed request to an address nobody chose.
      redirect: 'manual',
    })
  }
  const failed = async (operation: string, response: Response) => {
    const code = /<Code>(\w+)<\/Code>/.exec((await response.text()).slice(0, 2000))?.[1]
    if (code === 'XAmzContentSHA256Mismatch' || code === 'BadDigest') return new ChecksumMismatch()
    return new Error(`Storage refused ${operation}: ${response.status} ${code ?? ''}`)
  }

  return {
    async put(key, body, sha256) {
      const response = await send('PUT', `${bucket}/${key}`, sha256, body)
      if (!response.ok) throw await failed('PUT', response)
      await response.body?.cancel()
    },
    async get(key) {
      const response = await send('GET', `${bucket}/${key}`, NOTHING)
      if (response.status === 404) {
        await response.body?.cancel()
        return undefined
      }
      if (response.status !== 200 || !response.body) throw await failed('GET', response)
      return {
        body: response.body,
        size: Number(response.headers.get('content-length') ?? Number.NaN),
      }
    },
    async list(prefix) {
      const query = new URLSearchParams({ 'list-type': '2', prefix })
      const response = await send('GET', `${bucket}?${query}`, NOTHING)
      if (!response.ok) throw await failed('LIST', response)
      // Our keys consist of characters that XML never escapes.
      const keys = [...(await response.text()).matchAll(/<Key>([^<]*)<\/Key>/g)]
      return keys.map(([, key]) => key as string).filter((key) => key.startsWith(prefix))
    },
    async remove(keys) {
      const entries = keys.map((key) => `<Object><Key>${key}</Key></Object>`).join('')
      const body = new TextEncoder().encode(`<Delete><Quiet>true</Quiet>${entries}</Delete>`)
      const [hash, md5] = await Promise.all([
        crypto.subtle.digest('SHA-256', body),
        // Required by the protocol for this one request. It protects nothing here.
        crypto.subtle.digest('MD5', body),
      ])
      const digest = btoa(String.fromCharCode(...new Uint8Array(md5)))
      const response = await send('POST', `${bucket}?delete=`, new Uint8Array(hash), body, digest)
      if (!response.ok) throw await failed('DELETE', response)
      if ((await response.text()).includes('<Error>')) throw new Error('Storage kept some objects')
    },
  }
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
/** SHA-256 of an empty body. */
const NOTHING = Uint8Array.from(
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'.match(/../g) ?? [],
  (pair) => Number.parseInt(pair, 16),
)
