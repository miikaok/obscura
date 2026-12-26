// Compiles crates/obscura-wasm and generates its JavaScript bindings.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const root = fileURLToPath(new URL('..', import.meta.url))
const out = join(root, 'packages/sdk/wasm')
const env = {
  ...process.env,
  PATH: [join(root, '.tools/bin'), join(homedir(), '.cargo/bin'), process.env.PATH].join(':'),
  // iOS has supported WebAssembly SIMD since 16.4, below our minimum version.
  RUSTFLAGS: '-C target-feature=+simd128,+bulk-memory',
}
const run = (command, args) => execFileSync(command, args, { cwd: root, env, stdio: 'inherit' })

const version = readFileSync(join(root, 'crates/obscura-wasm/Cargo.toml'), 'utf8').match(
  /wasm-bindgen = "=(.+?)"/,
)[1]
if (!existsSync(join(root, '.tools/bin/wasm-bindgen'))) {
  run('cargo', [
    'install',
    'wasm-bindgen-cli',
    '--version',
    version,
    '--locked',
    '--root',
    '.tools',
  ])
}
run('cargo', [
  'build',
  '-p',
  'obscura-wasm',
  '--release',
  '--locked',
  '--target',
  'wasm32-unknown-unknown',
])
run('wasm-bindgen', [
  'target/wasm32-unknown-unknown/release/obscura_wasm.wasm',
  '--target',
  'web',
  '--out-dir',
  out,
  '--remove-name-section',
  '--remove-producers-section',
])
const wasm = readFileSync(join(out, 'obscura_wasm_bg.wasm'))
console.log(`obscura_wasm_bg.wasm: ${wasm.length} bytes, ${gzipSync(wasm).length} gzipped`)
