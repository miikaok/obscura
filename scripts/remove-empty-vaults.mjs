// Removes vaults that hold no files at all from a deployment, such as those of
// tests/e2e/live.spec.ts. Vaults with a single file in them are not touched.
//   node scripts/remove-empty-vaults.mjs [--yes]
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../apps/api', import.meta.url))
const query = (sql) => {
  const args = ['wrangler', 'd1', 'execute', 'DB', '--remote', '--json', '--command', sql]
  const output = execFileSync('npx', args, { cwd, encoding: 'utf8' })
  return JSON.parse(output.slice(output.indexOf('[')))[0].results
}
const empty = 'id NOT IN (SELECT vault_id FROM files)'
const [{ total, unused }] = query(
  `SELECT count(*) AS total, coalesce(sum(${empty}), 0) AS unused FROM vaults`,
)
console.log(`${unused} of ${total} vaults are empty.`)
if (unused > 0 && process.argv.includes('--yes')) {
  query(`DELETE FROM vaults WHERE ${empty}`)
  console.log(`Removed ${unused}.`)
} else if (unused > 0) {
  console.log('Run again with --yes to remove them. A vault you just created is empty too.')
}
