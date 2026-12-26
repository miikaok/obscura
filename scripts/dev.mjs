// Serves the built app and the API locally, with local D1 and R2.
//   node scripts/dev.mjs [--port 8787] [--state DIR]
// Run `npm run build` first. The setup code is "local-setup-code".
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const api = fileURLToPath(new URL('../apps/api', import.meta.url))
const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8787' },
    state: { type: 'string', default: join(api, '.wrangler/state') },
  },
})

// Same configuration as production, except for the limits on enrollments and
// vaults, which would stop a test suite that creates one vault per test.
const text = readFileSync(join(api, 'wrangler.jsonc'), 'utf8')
const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''))
config.ratelimits[0].simple.limit = 10_000
config.vars.MAX_VAULTS = '1000000'
config.vars.SETUP_CODE = 'local-setup-code'
const file = join(api, 'wrangler.dev.json')
writeFileSync(file, JSON.stringify(config, null, 2))

const wrangler = (...args) => ['wrangler', ...args, '--config', file, '--persist-to', values.state]
const options = {
  cwd: api,
  stdio: 'inherit',
  env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
}
execFileSync('npx', wrangler('d1', 'migrations', 'apply', 'DB', '--local'), options)
const server = spawn(
  'npx',
  wrangler('dev', '--local', '--port', values.port, '--ip', '127.0.0.1'),
  // A group of its own, because npx does not pass signals on to Wrangler.
  { ...options, detached: true },
)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.kill(-server.pid, signal))
}
server.on('exit', (code) => process.exit(code ?? 0))
