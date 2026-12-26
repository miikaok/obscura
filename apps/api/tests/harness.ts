import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { createSoftAuthenticator } from '../../../tests/support/authenticator'
import { FakeS3, S3 } from '../../../tests/support/s3'

export const ORIGIN = 'https://vault.test'
export const SETUP_CODE = 'test-setup-code'
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))

export const b64 = (bytes: Uint8Array | ArrayBuffer) =>
  Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString('base64url')
export const newId = () => b64(randomBytes(16))
export const sha = (data: Uint8Array) => b64(createHash('sha256').update(data).digest())

export async function startApi(
  options: {
    capBytes?: number
    enrollLimit?: number
    maxVaults?: number
    storage?: 'r2' | 's3'
  } = {},
) {
  const s3 = new FakeS3()
  const external = options.storage === 's3'
  const bundle = await build({
    entryPoints: [path('../src/index.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2024',
    conditions: ['workerd', 'worker', 'browser'],
  })
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]?.text ?? '',
      compatibilityDate: '2026-12-01',
      d1Databases: ['DB'],
      r2Buckets: external ? [] : ['VAULT'],
      // The only way out of the Worker. Anything but the storage gets a 404.
      outboundService: (request) => s3.handle(request as never) as never,
      ratelimits: {
        ENROLL_LIMIT: {
          namespace_id: '1001',
          simple: { limit: options.enrollLimit ?? 1000, period: 60 },
        },
      },
      bindings: {
        MAX_VAULTS: String(options.maxVaults ?? 1000),
        SETUP_CODE,
        ...(external
          ? {
              STORAGE_URL: S3.url,
              STORAGE_REGION: S3.region,
              STORAGE_ACCESS_KEY_ID: S3.accessKeyId,
              STORAGE_SECRET_ACCESS_KEY: S3.secretAccessKey,
            }
          : {}),
        STORAGE_CAP_BYTES: String(options.capBytes ?? 9_000_000_000),
      },
    }),
  )
  const db = await mf.getD1Database('DB')
  for (const name of readdirSync(path('../migrations')).sort()) {
    const sql = readFileSync(path(`../migrations/${name}`), 'utf8').replace(/--.*$/gm, '')
    for (const statement of sql.split(';')) {
      if (statement.trim()) await db.prepare(statement).run()
    }
  }
  const bucket = external ? undefined : await mf.getR2Bucket('VAULT')

  /** The objects as whoever runs the storage sees them. */
  const objects = {
    /** Where the parts of a file are, or were when it was last asked. */
    async folder(fileId: string): Promise<string> {
      const row = await db
        .prepare(`SELECT vault_id || '/' || folder || '/' AS path FROM files WHERE id = ?`)
        .bind(fileId)
        .first<{ path: string }>()
      if (!row) throw new Error(`No file ${fileId}`)
      return row.path
    },
    async keys(prefix = ''): Promise<string[]> {
      if (!bucket) return [...s3.objects.keys()].filter((key) => key.startsWith(prefix))
      const keys: string[] = []
      for (let cursor: string | undefined; ; ) {
        const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) })
        keys.push(...page.objects.map(({ key }) => key))
        if (!page.truncated) return keys
        cursor = page.cursor
      }
    },
    async read(key: string): Promise<Buffer> {
      const object = bucket ? await bucket.get(key) : undefined
      const bytes = object ? Buffer.from(await object.arrayBuffer()) : s3.objects.get(key)
      if (!bytes) throw new Error(`No object ${key}`)
      return bytes
    },
    async write(key: string, bytes: Uint8Array): Promise<void> {
      if (bucket) await bucket.put(key, bytes)
      else s3.objects.set(key, Buffer.from(bytes))
    },
    async remove(key: string): Promise<void> {
      if (bucket) await bucket.delete(key)
      else s3.objects.delete(key)
    },
  }

  async function call(
    method: string,
    route: string,
    init: {
      token?: string
      body?: unknown
      bytes?: Uint8Array
      headers?: Record<string, string>
    } = {},
  ) {
    const payload = init.bytes ?? (init.body === undefined ? undefined : JSON.stringify(init.body))
    const response = await mf.dispatchFetch(`${ORIGIN}/api/${route}`, {
      method,
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(payload === undefined ? {} : { 'content-length': `${Buffer.byteLength(payload)}` }),
        ...init.headers,
      },
      ...(payload === undefined ? {} : { body: payload }),
    })
    const buffer = Buffer.from(await response.arrayBuffer())
    const isJson = response.headers.get('content-type')?.includes('json')
    return {
      status: response.status,
      headers: response.headers,
      bytes: buffer,
      // biome-ignore lint/suspicious/noExplicitAny: test responses are asserted, not trusted
      body: (isJson ? JSON.parse(buffer.toString()) : null) as any,
    }
  }
  return { mf, db, objects, s3, call }
}

export type Api = Awaited<ReturnType<typeof startApi>>

/** Performs the client's part of enrollment with random stand-in secrets. */
export async function enroll(api: Api) {
  const passkey = createSoftAuthenticator()
  const begin = await api.call('POST', 'enroll/begin', {
    body: { kind: 'create', setupCode: SETUP_CODE },
  })
  const registration = await register(passkey, begin.body.challenge)
  const vaultId = newId()
  const enrollmentId = newId()
  const pinProof = randomBytes(32)
  const share = randomBytes(32)
  const recoveryId = newId()
  const recoveryProof = randomBytes(32)
  const recoveryKey = randomBytes(68)
  const finish = await api.call('POST', 'enroll/finish', {
    body: {
      ceremonyId: begin.body.ceremonyId,
      registration,
      enrollment: { id: enrollmentId, pinVerifier: sha(pinProof), share: b64(share) },
      vault: {
        id: vaultId,
        recoveryId,
        recoveryVerifier: sha(recoveryProof),
        recoveryKey: b64(recoveryKey),
      },
    },
  })
  if (finish.status !== 200) throw new Error(`enroll failed: ${finish.body.error}`)
  return {
    passkey,
    vaultId,
    enrollmentId,
    pinProof: b64(pinProof),
    share: b64(share),
    recoveryId,
    recoveryProof: b64(recoveryProof),
    recoveryKey: b64(recoveryKey),
    credentialId: registration.id,
    token: finish.body.token as string,
  }
}

export type Account = Awaited<ReturnType<typeof enroll>>

export async function register(
  passkey: ReturnType<typeof createSoftAuthenticator>,
  challenge: string,
  origin = ORIGIN,
) {
  const credential = await passkey.create(
    {
      challenge: Buffer.from(challenge, 'base64url'),
      rp: { name: 'Obscura', id: new URL(origin).hostname },
      user: { id: randomBytes(16), name: 'vault', displayName: 'vault' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    },
    origin,
  )
  return {
    id: credential.id,
    clientDataJSON: b64(credential.response.clientDataJSON),
    attestationObject: b64(credential.response.attestationObject as ArrayBuffer),
  }
}

export async function assertPasskey(account: Account, challenge: string, origin = ORIGIN) {
  const credential = await account.passkey.get(
    {
      challenge: Buffer.from(challenge, 'base64url'),
      allowCredentials: [
        { type: 'public-key', id: Buffer.from(account.credentialId, 'base64url') },
      ],
    },
    origin,
  )
  return {
    id: credential.id,
    clientDataJSON: b64(credential.response.clientDataJSON),
    authenticatorData: b64(credential.response.authenticatorData as ArrayBuffer),
    signature: b64(credential.response.signature as ArrayBuffer),
  }
}

/** Passkey step only: a stage 1 session. */
export async function signIn(api: Api, account: Account) {
  const begin = await api.call('POST', 'session/begin', {
    body: { enrollmentId: account.enrollmentId },
  })
  return api.call('POST', 'session/finish', {
    body: {
      ceremonyId: begin.body.ceremonyId,
      assertion: await assertPasskey(account, begin.body.challenge),
    },
  })
}

/** Random-looking bytes behind the header of a sealed chunk. */
export function part(size: number, seed = 1, kind = 1): Uint8Array {
  const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed * 17) & 255)
  bytes.set([0x4f, 0x42, 0x53, 1, kind, 1, 0, 0])
  return bytes
}
export const manifest = (size = 200) => part(size, 1, 2)
export const thumbnail = (size = 100) => part(size, 1, 3)

export async function putPart(
  api: Api,
  token: string,
  fileId: string,
  name: string | number,
  bytes: Uint8Array,
  checksum = sha(bytes),
) {
  return api.call('PUT', `uploads/${fileId}/parts/${name}`, {
    token,
    bytes,
    headers: { 'x-obs-sha256': checksum },
  })
}

export async function createUpload(api: Api, token: string, chunkCount = 3, partBytes = 1000) {
  const id = newId()
  const recordId = newId()
  const result = await api.call('POST', 'uploads', {
    token,
    body: { id, recordId, chunkCount, partBytes, record: b64(randomBytes(548)) },
  })
  return { id, recordId, result }
}
