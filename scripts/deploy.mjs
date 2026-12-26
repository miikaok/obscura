// Builds, tests and deploys Obscura to the Cloudflare account Wrangler is
// logged in to, then compares what is served with what was built.
//   node scripts/deploy.mjs [--prebuilt] [--move-storage]
// --prebuilt deploys the build that is there, for pipelines that tested it.
// --move-storage switches a vault that has files to another bucket. Copy all
// objects there afterwards: from then on nothing new arrives in the old one.
// Encrypted files go to R2, or to the S3 bucket that .storage.env describes.
// The first run creates the database, the bucket and the setup code. It stops
// if anything with these names exists already. Later runs reuse them.
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asSecrets, checkStorage, readStorage } from './check-storage.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const api = join(root, 'apps/api')
const configFile = join(api, 'wrangler.jsonc')
const codeFile = join(root, '.setup-code')
const UNSET = '00000000-0000-0000-0000-000000000000'
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }

const run = (command, args, cwd = root) =>
  execFileSync(command, args, { cwd, env, stdio: 'inherit' })
const wrangler = (...args) =>
  execFileSync('npx', ['wrangler', ...args], { cwd: api, env, encoding: 'utf8' })
const config = readFileSync(configFile, 'utf8')
const value = (key) => new RegExp(`"${key}": "([^"]+)"`).exec(config)?.[1]
const [worker, database, bucket] = ['name', 'database_name', 'bucket_name'].map(value)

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

function createStorage() {
  const databases = JSON.parse(wrangler('d1', 'list', '--json'))
  const own = !storage
  const taken = [
    databases.some(({ name }) => name === database) && `database ${database}`,
    own && exists('r2', 'bucket', 'info', bucket) && `bucket ${bucket}`,
    exists('deployments', 'list', '--name', worker) && `worker ${worker}`,
  ].filter(Boolean)
  if (taken.length) {
    throw new Error(
      `Already on this account: ${taken.join(', ')}. If they belong to this vault, put the id of ` +
        'the database into apps/api/wrangler.jsonc. Otherwise choose other names there.',
    )
  }
  wrangler('d1', 'create', database, '--location', 'eeur')
  if (own) wrangler('r2', 'bucket', 'create', bucket, '--location', 'eeur')
  const created = JSON.parse(wrangler('d1', 'list', '--json')).find(({ name }) => name === database)
  if (!created?.uuid) throw new Error('The new database is not listed.')
  writeFileSync(configFile, config.replace(UNSET, created.uuid))
  console.log(`Created the database ${database}${own ? ` and the private bucket ${bucket}` : ''}.`)
}

/** 100 bits, without letters that look alike. */
function createSetupCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  const letters = Array.from({ length: 21 }, () => alphabet[randomInt(alphabet.length)]).join('')
  const code = letters.match(/.{7}/g).join('-')
  writeFileSync(codeFile, `${code}\n`, { mode: 0o600, flag: 'wx' })
  console.log(`Wrote the setup code to ${codeFile}. It is needed once, to create the vault.`)
}

const query = (sql) =>
  JSON.parse(wrangler('d1', 'execute', 'DB', '--remote', '--json', '--command', sql))[0].results

/** Where the files go from now on. Refuses to leave existing files behind. */
function chooseAddress() {
  const [{ address, files }] = query(
    'SELECT (SELECT address FROM storage) AS address, (SELECT count(*) FROM files) AS files',
  )
  const current = address ?? `r2:${bucket}`
  if (CI) return current
  const wanted = storage?.url ?? `r2:${bucket}`
  if (wanted === current) return wanted
  // Without .storage.env, a second computer would go back to R2 unasked.
  if ((files > 0 || !storage) && !process.argv.includes('--move-storage')) {
    throw new Error(
      `The files of this vault are in ${current}, and this would switch to ${wanted}. If that is ` +
        'intended, repeat this with --move-storage and see docs/deploying.md.',
    )
  }
  moved = files > 0 ? `Now copy every object from ${current} to ${wanted}.` : ''
  return wanted
}

let moved = ''
const { CI } = process.env
const storage = CI ? undefined : await readStorage()
if (storage) {
  for (const note of await checkStorage(storage)) console.log(`Note on ${storage.url}: ${note}`)
}
if (!process.argv.includes('--prebuilt')) {
  run('npm', ['run', 'build'])
  run('npm', ['run', 'lint'])
  run('npm', ['run', 'typecheck'])
  for (const suite of ['test:core', 'test:api', 'test:sdk']) run('npm', ['run', suite])
}

// A pipeline updates what exists. It must not replace the setup code, whose
// owner would not learn about it.
if (CI && config.includes(UNSET)) throw new Error('Deploy once from a computer first.')
if (config.includes(UNSET)) createStorage()
if (!CI && !existsSync(codeFile)) createSetupCode()
run('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote'], api)

const address = chooseAddress()
// Before the server uses it, so that no failure in between can hide the change.
query(`INSERT OR REPLACE INTO storage (id, address) VALUES (0, '${address}')`)
const deployed = join(api, 'wrangler.deploy.json')
const settings = JSON.parse(readFileSync(configFile, 'utf8').replace(/^\s*\/\/.*$/gm, ''))
// With another bucket in use, the server gets no access to R2.
if (!address.startsWith('r2:')) delete settings.r2_buckets
writeFileSync(deployed, JSON.stringify(settings, null, 2))
const deploy = (...args) => wrangler('deploy', '--config', deployed, ...args)

function deployWithSecrets() {
  // Through a file, because arguments are visible to every process.
  const secrets = join(root, '.setup-code.json')
  try {
    const values = {
      SETUP_CODE: readFileSync(codeFile, 'utf8').trim(),
      ...(storage ? asSecrets(storage) : {}),
    }
    writeFileSync(secrets, JSON.stringify(values), { mode: 0o600 })
    return deploy('--secrets-file', secrets)
  } finally {
    if (existsSync(secrets)) unlinkSync(secrets)
  }
}
const output = CI ? deploy() : deployWithSecrets()
if (address.startsWith('r2:')) {
  // Left over from a bucket used earlier, these would still take precedence.
  const names = JSON.parse(wrangler('secret', 'list', '--format', 'json')).map(({ name }) => name)
  for (const name of names.filter((name) => name.startsWith('STORAGE_'))) {
    execFileSync('npx', ['wrangler', 'secret', 'delete', name], { cwd: api, env, input: 'y\n' })
  }
}
const url = /https:\/\/\S+\.workers\.dev/.exec(output)?.[0]
if (!url) throw new Error(`Wrangler printed no address:\n${output}`)
run('node', ['scripts/verify-deployment.mjs', url])
if (moved) console.log(moved)
