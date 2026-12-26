// Builds, tests and deploys Obscura to the Cloudflare account Wrangler is
// logged in to, then compares what is served with what was built.
//   node scripts/deploy.mjs [--prebuilt]
// --prebuilt deploys the build that is there, for pipelines that tested it.
// Only files are deployed. The vault lives in the bucket that .storage.env
// describes. Without that file, the first run creates a private R2 bucket. It
// stops if there is a bucket or an app of the same name already.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allowsApp, checkStorage, corsRules, readStorage, settingsFile } from './check-storage.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const BUCKET = 'obscura-vault'
/** The free tier holds 10 GB, and Cloudflare would bill what goes beyond. */
const R2_CAP = '9000000000'
const R2_ADDRESS = /^https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com\/([\w-]+)$/
const { CI } = process.env
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }

const run = (command, args) => execFileSync(command, args, { cwd: root, env, stdio: 'inherit' })
const wrangler = (...args) =>
  execFileSync('npx', ['wrangler', ...args], { cwd: root, env, encoding: 'utf8' })
const worker = /"name": "([^"]+)"/.exec(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'))?.[1]

const exists = (...args) => {
  try {
    wrangler(...args)
    return true
  } catch (error) {
    // Anything but a clear "not there" has to stop the deployment.
    if (/does not exist|not found|10006|10007/i.test(`${error.stdout}${error.stderr}`)) return false
    throw error
  }
}

function createBucket() {
  const taken = [
    exists('r2', 'bucket', 'info', BUCKET) && `bucket ${BUCKET}`,
    exists('deployments', 'list', '--name', worker) && `app ${worker}`,
  ].filter(Boolean)
  if (taken.length) {
    throw new Error(
      `Already on this account: ${taken.join(', ')}. If they belong to this vault, put the ` +
        'address of the bucket into .storage.env. See .storage.env.example.',
    )
  }
  const accounts = new Set(wrangler('whoami').match(/\b[0-9a-f]{32}\b/g))
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.size === 1 && [...accounts][0])
  if (!account) throw new Error('Set CLOUDFLARE_ACCOUNT_ID to the account that should be used.')
  wrangler('r2', 'bucket', 'create', BUCKET, '--location', 'eeur')
  const address = `https://${account}.r2.cloudflarestorage.com/${BUCKET}`
  writeFileSync(settingsFile, `STORAGE_URL=${address}\nSTORAGE_CAP_BYTES=${R2_CAP}\n`, {
    mode: 0o600,
    flag: 'wx',
  })
  console.log(`Created the private bucket ${BUCKET}, and wrote its address to .storage.env.`)
}

/** Lets the app use the bucket, and no other website. */
function allowApp(bucket, origin) {
  const { origins, methods, headers } = corsRules([origin])
  const folder = mkdtempSync(join(tmpdir(), 'obscura-'))
  try {
    const file = join(folder, 'cors.json')
    const allowed = { origins, methods, headers }
    writeFileSync(file, JSON.stringify({ rules: [{ allowed, maxAgeSeconds: 7200 }] }))
    wrangler('r2', 'bucket', 'cors', 'set', bucket, '--file', file, '--force')
  } finally {
    rmSync(folder, { recursive: true })
  }
}

if (!CI && !existsSync(settingsFile)) createBucket()
const storage = readStorage()
if (!storage) throw new Error('STORAGE_URL is not set.')
if (storage.accessKeyId) {
  for (const note of await checkStorage(storage)) console.log(`Note on ${storage.url}: ${note}`)
}
env.STORAGE_URL = storage.url
env.STORAGE_REGION = storage.region
env.STORAGE_CAP_BYTES = storage.cap
if (!process.argv.includes('--prebuilt')) {
  run('npm', ['run', 'build'])
  for (const check of ['lint', 'typecheck', 'test:core', 'test:sdk']) run('npm', ['run', check])
}
const place = join(root, 'apps/web/dist/storage.json')
const built = existsSync(place) && JSON.parse(readFileSync(place, 'utf8')).url
if (built !== storage.url) throw new Error('This build is not for the storage of this deployment.')

const output = wrangler('deploy')
const url = /https:\/\/\S+\.workers\.dev/.exec(output)?.[0]
if (!url) throw new Error(`Wrangler printed no address:\n${output}`)
const bucket = R2_ADDRESS.exec(storage.url)?.[1]
if (bucket && !CI) allowApp(bucket, url)
run('node', ['scripts/verify-deployment.mjs', url])
let allowed = await allowsApp(storage.url, url)
// New rules take a moment to arrive everywhere.
for (let attempt = 0; attempt < 10 && !allowed; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 3_000))
  allowed = await allowsApp(storage.url, url)
}
if (!allowed) {
  console.log(
    `One step is left. Set these CORS rules for the bucket at your provider:\n${JSON.stringify(corsRules([url]), null, 2)}`,
  )
  process.exitCode = 1
}
