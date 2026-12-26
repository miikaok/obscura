// Serves the built app, and an S3 storage in memory for it.
//   node scripts/dev.mjs [--port 8787] [--bucket http://localhost:9000/vault]
// Run `npm run build` first. The storage forgets everything when this ends.
// With --bucket, the app uses that bucket instead of the one in memory.
import { parseArgs } from 'node:util'
import { Network } from '../tests/support/network.ts'
import { S3 } from '../tests/support/s3.ts'

const { port, bucket } = parseArgs({
  options: { port: { type: 'string', default: '8787' }, bucket: { type: 'string' } },
}).values
const network = await Network.start({ port: Number(port), capBytes: 9_000_000_000, bucket })
console.log(`Obscura:           ${network.url}`)
if (!bucket) {
  console.log(`Access key ID:     ${S3.accessKeyId}
Secret access key: ${S3.secretAccessKey}`)
}
