// Runs every TypeScript project in parallel and fails if any of them fails.
import { spawn } from 'node:child_process'

const projects = [
  'packages/sdk',
  'apps/api',
  'apps/web',
  'apps/web/src/sw',
  'apps/web/build',
  'tests',
]
const results = await Promise.all(
  projects.map(
    (project) =>
      new Promise((resolve) => {
        const run = spawn('npx', ['tsc', '--noEmit', '--pretty', 'false', '-p', project], {
          stdio: 'inherit',
        })
        run.on('exit', resolve)
      }),
  ),
)
process.exit(results.some((code) => code !== 0) ? 1 : 0)
