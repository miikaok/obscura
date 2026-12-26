// Tests the bucket described in .storage.env with the code that the app uses.
// Writes small objects under random names and removes them again.
//   node scripts/check-storage.mjs [https://address-of-the-app]
// With the address, it also tests that the app may use the bucket (CORS).
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { AwsClient } from 'aws4fetch'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
export const settingsFile = `${root}.storage.env`
const NAMES = [
  'STORAGE_URL',
  'STORAGE_REGION',
  'STORAGE_CAP_BYTES',
  'STORAGE_ACCESS_KEY_ID',
  'STORAGE_SECRET_ACCESS_KEY',
]

/** The settings of this deployment, or undefined if there are none yet. */
export function readStorage(env = process.env) {
  const values = existsSync(settingsFile) ? parseEnv(readFileSync(settingsFile, 'utf8')) : env
  if (values !== env) {
    const unknown = Object.keys(values).filter((name) => !NAMES.includes(name))
    if (unknown.length) throw new Error(`.storage.env: unknown setting ${unknown.join(', ')}`)
  }
  const [url, region, cap, accessKeyId, secretAccessKey] = NAMES.map((name) => values[name]?.trim())
  if (!url) return undefined
  if (!/^https:\/\/[\w.:-]+(\/[\w./-]*)?$/.test(url)) {
    throw new Error('STORAGE_URL has to be the plain https:// address of a bucket')
  }
  if (cap && !/^\d+$/.test(cap)) throw new Error('STORAGE_CAP_BYTES has to be a number of bytes')
  return {
    url: url.replace(/\/+$/, ''),
    region: region ?? '',
    cap: cap ?? '',
    ...(accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : {}),
  }
}

/** The app's own client. Bundled, because its sources are written for a bundler. */
async function loadBucket() {
  const { outputFiles } = await build({
    entryPoints: [`${root}packages/sdk/src/bucket.ts`],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
  })
  const source = Buffer.from(outputFiles[0].contents).toString('base64')
  return import(`data:text/javascript;base64,${source}`)
}

/** What the bucket has to allow. Many dashboards take exactly this. */
export const corsRules = (origins) => ({
  origins,
  methods: ['GET', 'PUT', 'DELETE'],
  headers: ['authorization', 'if-none-match', 'x-amz-content-sha256', 'x-amz-date'],
})

/** Whether a page from `origin` may do all that the app does. */
export async function allowsApp(url, origin) {
  const { methods, headers } = corsRules([origin])
  const answers = methods.map(async (method) => {
    const response = await fetch(`${url}/vault`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': method,
        'access-control-request-headers': headers.join(','),
      },
    })
    const allowed = response.headers.get('access-control-allow-origin')
    return response.ok && (allowed === origin || allowed === '*')
  })
  return (await Promise.all(answers)).every(Boolean)
}

/** Throws if the bucket is not fit for use. Returns what the owner should know. */
export async function checkStorage(config) {
  const { Bucket } = await loadBucket()
  const bucket = new Bucket((url, init) => fetch(url, init), config, { retry: false })
  const folder = `check/${randomBytes(12).toString('hex')}/`
  const key = `${folder}object`
  const bytes = new Uint8Array(randomBytes(200_000))
  const notes = []
  const demand = (good, text) => {
    if (!good) throw new Error(text)
  }
  const codeOf = (work) =>
    work.then(
      () => 'done',
      (error) => error.code ?? error.message,
    )
  try {
    await bucket.put(key, bytes)
    const altered = await codeOf(
      bucket.put(`${folder}altered`, bytes, { hash: new Uint8Array(32) }),
    )
    demand(altered !== 'done', 'The provider does not verify what it receives. Do not use it.')
    demand(Buffer.from(await bucket.get(key)).equals(bytes), 'An object came back changed.')
    const listed = [...(await bucket.list(folder))].join()
    demand(listed === `${key},${bytes.length}`, 'The list of objects is wrong.')
    for (const address of [`${config.url}/${key}`, `${config.url}?list-type=2`]) {
      const { status } = await fetch(address, { redirect: 'manual' })
      demand(status >= 300, `The bucket is public: anyone can open ${new URL(address).pathname}`)
    }
    if ((await codeOf(bucket.put(key, bytes, { onlyNew: true }))) !== 'conflict') {
      notes.push(
        'The provider does not support writing only if nothing is there. Never set up two vaults ' +
          'in this bucket at the same moment.',
      )
    }
    const removal = await codeOf(bucket.remove(key))
    if (removal === 'storage_rejected') {
      notes.push(`This key cannot delete. Deleted items will only be hidden. ${key} stays behind.`)
    } else {
      demand(removal === 'done', `Deleting failed: ${removal}`)
      demand((await codeOf(bucket.get(key))) === 'not_found', 'A deleted object can still be read.')
    }
  } catch (error) {
    for (const name of [key, `${folder}altered`]) await bucket.remove(name).catch(() => {})
    throw error
  }

  // Some providers keep old versions, which would hold on to deleted files.
  const aws = new AwsClient({ ...config, service: 's3' })
  const response = await aws.fetch(`${config.url}?versions=&prefix=${encodeURIComponent(folder)}`, {
    headers: { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
  })
  const text = await response.text()
  if (!response.ok) notes.push('Could not find out whether deleted objects are kept as versions.')
  else if (text.includes('<Version>')) {
    notes.push(
      'This bucket keeps deleted objects as old versions. That protects against a stolen storage ' +
        'key, but costs space, and deleted files stay readable to whoever has the bucket and the ' +
        'vault key. Set how long they are kept.',
    )
  }
  return notes
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = readStorage()
  if (!config?.accessKeyId) {
    console.error('The address and a key are needed in .storage.env. See .storage.env.example.')
    process.exit(1)
  }
  try {
    const notes = await checkStorage(config)
    console.log(`${config.url} can hold the vault.`)
    for (const note of notes) console.log(`Note: ${note}`)
    const origin = process.argv[2] && new URL(process.argv[2]).origin
    if (origin && !(await allowsApp(config.url, origin))) {
      throw new Error(
        `The app at ${origin} may not use it yet. Set these CORS rules at the provider:\n` +
          JSON.stringify(corsRules([origin]), null, 2),
      )
    }
  } catch (error) {
    console.error(`${config.url}: ${error.message}`)
    process.exit(1)
  }
}
