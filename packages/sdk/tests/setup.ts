import { readFileSync } from 'node:fs'
import { core } from '../src/core'

const wasm = readFileSync(new URL('../wasm/obscura_wasm_bg.wasm', import.meta.url))
core.initSync({ module: wasm })
