// Tests the S3 bucket described in .storage.env with the code that the server
// uses. Writes two small objects under a random name and removes them again.
//   node scripts/check-storage.mjs
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { AwsClient } from 'aws4fetch'
import { ChecksumMismatch, s3Store } from '../apps/api/src/object-store.ts'

const file = fileURLToPath(new URL('../.storage.env', import.meta.url))
const NAMES = [
  'STORAGE_URL',
  'STORAGE_REGION',
  'STORAGE_ACCESS_KEY_ID',
  'STORAGE_SECRET_ACCESS_KEY',
]

// The server's runtime has MD5, which the protocol wants for deletions. Node's
// Web Crypto does not.
const { subtle } = globalThis.crypto
const digest = subtle.digest.bind(subtle)
subtle.digest = async (name, data) =>
  name === 'MD5'
    ? new Uint8Array(createHash('md5').update(data).digest()).buffer
    : digest(name, data)

/** The settings for the server, or undefined if the vault uses R2. */
export async function readStorage() {
  if (!existsSync(file)) return undefined
  const values = parseEnv(readFileSync(file, 'utf8'))
  const unknown = Object.keys(values).filter((name) => !NAMES.includes(name))
  if (unknown.length) throw new Error(`.storage.env: unknown setting ${unknown.join(', ')}`)
  const [url, region, accessKeyId, secretAccessKey] = NAMES.map((name) => values[name]?.trim())
  if (!url || !accessKeyId || !secretAccessKey) {
    throw new Error('.storage.env: the address and both parts of the key are needed')
  }
  const config = {
    url: url.replace(/\/+$/, ''),
    region: region ?? '',
    accessKeyId,
    secretAccessKey,
  }
  s3Store(config)
  if (!/^https:\/\/[\w.:-]+(\/[\w./-]*)?$/.test(config.url)) {
    throw new Error('.storage.env: the address has unusual characters')
  }
  // Written down as it is used, so that a later change here reaches the server.
  config.region = (await signed(config, config.url)).headers
    .get('authorization')
    .match(/Credential=[^,]*\/\d{8}\/([^/]+)\/s3\//)[1]
  return config
}

export const asSecrets = ({ url, region, accessKeyId, secretAccessKey }) => ({
  STORAGE_URL: url,
  STORAGE_REGION: region,
  STORAGE_ACCESS_KEY_ID: accessKeyId,
  STORAGE_SECRET_ACCESS_KEY: secretAccessKey,
})

const signed = ({ accessKeyId, secretAccessKey, region }, address) =>
  new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3' }).sign(address, {
    headers: { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
  })

/** Throws if the bucket is not fit for use. Returns what the owner should know. */
export async function checkStorage(config) {
  const store = s3Store(config)
  const folder = `check-${randomBytes(12).toString('hex')}/`
  const key = `${folder}object`
  const bytes = new Uint8Array(randomBytes(200_000))
  const sha256 = new Uint8Array(createHash('sha256').update(bytes).digest())
  const notes = []
  const demand = (good, text) => {
    if (!good) throw new Error(text)
  }
  try {
    await store.put(key, bytes, sha256)
    const refused = await store.put(`${folder}altered`, bytes, new Uint8Array(32)).then(
      () => false,
      (error) => error instanceof ChecksumMismatch,
    )
    demand(refused, 'The provider does not verify what it receives. Do not use it.')
    const object = await store.get(key)
    demand(object, 'An object that was just stored cannot be found.')
    const read = new Uint8Array(await new Response(object.body).arrayBuffer())
    demand(object.size === bytes.length, 'The provider does not report the size of objects.')
    demand(Buffer.from(read).equals(bytes), 'An object came back changed.')
    demand((await store.list(folder)).join() === key, 'The list of objects is wrong.')
    for (const address of [`${config.url}/${key}`, `${config.url}?list-type=2`]) {
      const { status } = await fetch(address, { redirect: 'manual' })
      demand(status >= 300, `The bucket is public: anyone can open ${new URL(address).pathname}`)
    }
    await store.remove([key, `${folder}never-stored`])
  } catch (error) {
    await store.remove([key, `${folder}altered`]).catch(() => {})
    throw error
  }
  demand((await store.get(key)) === undefined, 'A deleted object can still be read.')

  // Some providers keep old versions, which would hold on to deleted files.
  const versions = `${config.url}?versions=&prefix=${encodeURIComponent(folder)}`
  const response = await fetch(await signed(config, versions))
  const text = await response.text()
  if (!response.ok) notes.push('Could not find out whether deleted objects are kept as versions.')
  else if (text.includes('<Version>')) {
    notes.push(
      'This bucket keeps deleted objects as old versions, which cost space and stay readable to ' +
        'whoever has the bucket and the keys. Set it to keep only the latest version.',
    )
  }
  return notes
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = await readStorage()
  if (!config) {
    console.error('There is no .storage.env. See .storage.env.example.')
    process.exit(1)
  }
  try {
    const notes = await checkStorage(config)
    console.log(`${config.url} (region ${config.region}) can hold the vault.`)
    for (const note of notes) console.log(`Note: ${note}`)
  } catch (error) {
    console.error(`${config.url} (region ${config.region}): ${error.message}`)
    process.exit(1)
  }
}
