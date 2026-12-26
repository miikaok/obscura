import { expect, test } from 'vitest'
import { runBenchmark } from '../src/bench/run'
import { core, loadCore } from '../src/core'

test('both cores agree on manifest, digest and PIN key', async () => {
  await loadCore()
  const report = await runBenchmark(
    async (pin, salt, { memoryKib, passes, lanes }) =>
      core.derivePinKey(pin, salt, memoryKib, passes, lanes) as Uint8Array<ArrayBuffer>,
    { sizeMiB: 4, chunkMiB: [1], rounds: 1 },
  )
  // The run throws when results differ; here only the shape is checked.
  expect(report.rows.map((row) => row.core)).toEqual(['rust', 'typescript'])
  expect(report.rows.every((row) => row.importRate > 0 && row.exportRate > 0)).toBe(true)
})
