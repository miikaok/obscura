// Compares a deployment with the local build, byte for byte, and checks that
// the API refuses strangers. Anyone can run it from a clean checkout, as long
// as they use the tool versions pinned there.
//   node scripts/verify-deployment.mjs https://obscura.example.workers.dev
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const origin = new URL(process.argv[2] ?? '').origin
const dist = fileURLToPath(new URL('../apps/web/dist', import.meta.url))
const problems = []
const check = (good, text) => good || problems.push(text)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const load = (path, init) =>
  fetch(origin + path, { redirect: 'manual', cache: 'no-store', ...init })

const files = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name !== '_headers')
  .map((entry) => join(entry.parentPath, entry.name))
const pathOf = (file) => `/${relative(dist, file).replaceAll(sep, '/')}`.replace('/index.html', '/')

// A new deployment needs a few seconds to reach every location.
const home = sha256(readFileSync(join(dist, 'index.html')))
for (let attempt = 0; attempt < 20; attempt++) {
  const response = await load('/').catch(() => undefined)
  if (response?.ok && sha256(new Uint8Array(await response.arrayBuffer())) === home) break
  await new Promise((resolve) => setTimeout(resolve, 3_000))
}

const queue = [...files]
const compare = async () => {
  for (let file = queue.pop(); file; file = queue.pop()) {
    const wanted = sha256(readFileSync(file))
    let status = 0
    let same = false
    // Some locations may not have a new file yet.
    for (let attempt = 0; attempt < 6 && !same; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt))
      const response = await load(pathOf(file))
      status = response.status
      same = status === 200 && sha256(new Uint8Array(await response.arrayBuffer())) === wanted
    }
    check(
      same,
      `${pathOf(file)}: ${status === 200 ? 'differs from the build' : `status ${status}`}`,
    )
  }
}
await Promise.all(Array.from({ length: 6 }, compare))

const rules = readFileSync(join(dist, '_headers'), 'utf8').split(/\n(?=\/)/)
const expected = rules[0].split('\n').slice(1).filter(Boolean)
const { headers } = await load('/')
for (const line of expected) {
  const at = line.indexOf(':')
  const name = line.slice(0, at).trim()
  check(headers.get(name) === line.slice(at + 1).trim(), `header ${name}: ${headers.get(name)}`)
}
check(!headers.has('set-cookie'), 'the page sets a cookie')

const id = 'A'.repeat(22)
const refused = [
  ['GET', '/api/vault'],
  ['DELETE', '/api/session'],
  ['GET', '/api/records'],
  ['GET', '/api/uploads'],
  ['POST', '/api/uploads'],
  ['GET', `/api/uploads/${id}/parts`],
  ['PUT', `/api/uploads/${id}/parts/0`],
  ['POST', `/api/uploads/${id}/publish`],
  ['GET', `/api/files/${id}/parts/0`],
  ['POST', `/api/files/${id}/delete`],
]
for (const [method, path] of refused) {
  const response = await load(path, { method, headers: { origin } })
  check([401, 403].includes(response.status), `${method} ${path}: status ${response.status}`)
  check(response.headers.get('cache-control')?.includes('no-store'), `${path}: may be cached`)
}
for (const path of files.filter((file) => file.endsWith('.js')).map(pathOf)) {
  const response = await load(`${path}.map`)
  check(!response.ok, `${path}.map is public`)
}

if (problems.length) {
  console.error(`${origin} does not match:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log(
  `${origin} serves exactly this build: ${files.length} files, ${expected.length} headers.`,
)
