// Builds, tests and deploys Obscura to the Cloudflare account Wrangler is
// logged in to, then compares what is served with what was built.
//   node scripts/deploy.mjs [--prebuilt]
// --prebuilt deploys the build that is there, for pipelines that tested it.
// The first run creates the database, the bucket and the setup code. It stops
// if anything with these names exists already. Later runs reuse them.
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  const taken = [
    databases.some(({ name }) => name === database) && `database ${database}`,
    exists('r2', 'bucket', 'info', bucket) && `bucket ${bucket}`,
    exists('deployments', 'list', '--name', worker) && `worker ${worker}`,
  ].filter(Boolean)
  if (taken.length) {
    throw new Error(
      `Already on this account: ${taken.join(', ')}. If they belong to this vault, put the id of ` +
        'the database into apps/api/wrangler.jsonc. Otherwise choose other names there.',
    )
  }
  wrangler('d1', 'create', database, '--location', 'eeur')
  wrangler('r2', 'bucket', 'create', bucket, '--location', 'eeur')
  const created = JSON.parse(wrangler('d1', 'list', '--json')).find(({ name }) => name === database)
  if (!created?.uuid) throw new Error('The new database is not listed.')
  writeFileSync(configFile, config.replace(UNSET, created.uuid))
  console.log(`Created the database ${database} and the private bucket ${bucket}.`)
}

/** 100 bits, without letters that look alike. */
function createSetupCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  const letters = Array.from({ length: 21 }, () => alphabet[randomInt(alphabet.length)]).join('')
  const code = letters.match(/.{7}/g).join('-')
  writeFileSync(codeFile, `${code}\n`, { mode: 0o600, flag: 'wx' })
  console.log(`Wrote the setup code to ${codeFile}. It is needed once, to create the vault.`)
}

const { CI } = process.env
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

function deployWithCode() {
  // Through a file, because arguments are visible to every process.
  const secrets = join(root, '.setup-code.json')
  try {
    writeFileSync(secrets, JSON.stringify({ SETUP_CODE: readFileSync(codeFile, 'utf8').trim() }), {
      mode: 0o600,
    })
    return wrangler('deploy', '--secrets-file', secrets)
  } finally {
    if (existsSync(secrets)) unlinkSync(secrets)
  }
}
const output = CI ? wrangler('deploy') : deployWithCode()
const url = /https:\/\/\S+\.workers\.dev/.exec(output)?.[0]
if (!url) throw new Error(`Wrangler printed no address:\n${output}`)
run('node', ['scripts/verify-deployment.mjs', url])
