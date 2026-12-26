# Deploying, costs and recovery

Every deployment is one private vault on your own Cloudflare account. Keep its address to yourself:
it is not a secret, but nobody else has a reason to know it.

## Before you store anything real

1. **Run the [iPhone test](testing.md#iphone-test).**
2. **Decide on the address.** On `workers.dev` anyone can use up the free 100,000 requests a day. A
   domain of your own can have a rate-limiting rule in front. Set the route in `wrangler.jsonc`, set
   `workers_dev` to `false` and add the rule in the dashboard. Passkeys and the device key belong to
   one address, so after a move every device has to use the recovery phrase once. Files stay.
3. **Protect the Cloudflare account** with a hardware key or passkey. It can replace the app.

## Set up from scratch

```sh
git clone https://github.com/miikaok/obscura.git && cd obscura
npm ci --ignore-scripts
npx wrangler login
npm run deploy
```

The first run creates the database, a private bucket and the setup code, and stops if something with
these names exists. **Before it, set `database_id` in `apps/api/wrangler.jsonc` to
`00000000-0000-0000-0000-000000000000`.** The one in this repository belongs to its author. R2 has to
be enabled once in the dashboard, which asks for a payment method even for the free tier.

Every run builds, runs lint, type checks and the unit suites, applies migrations, deploys, and then
compares each served file with the build.

To keep the files somewhere else than R2, [set up the bucket](#your-own-bucket) before the first run.

Then, on the iPhone: open the address in Safari, choose Share and Add to Home Screen, open Obscura
from there, and create the vault with the setup code. The code stops working once the vault exists.

## Your own bucket

Any provider with an S3-compatible API works, as long as it has a certificate that Cloudflare trusts.

1. Create a **private** bucket and a key that can read, write, list and delete in this bucket only.
2. Copy `.storage.env.example` to `.storage.env` and fill in the HTTPS address of the bucket and the
   key. Git ignores that file.
3. `node scripts/check-storage.mjs` tries it out with the code the server uses. It stops if the
   bucket is public or does not verify what it receives, and tells you if it keeps old versions.
4. `npm run deploy` runs the same check and hands the address and key to the server as secrets. R2 is
   then not used, and the server loses its access to it.

| Provider | Address | Note |
| --- | --- | --- |
| Amazon S3 | `https://BUCKET.s3.REGION.amazonaws.com` | |
| Backblaze B2 | `https://s3.REGION.backblazeb2.com/BUCKET` | Keeps old versions by default. Set the lifecycle to "Keep only the last version" |
| Cloudflare R2, another account | `https://ACCOUNT.r2.cloudflarestorage.com/BUCKET` | |
| Google Cloud Storage | `https://storage.googleapis.com/BUCKET` | Needs an HMAC key |
| MinIO, SeaweedFS | `https://your-host/BUCKET` | The only two we have tested, on 26 December 2026. The others follow their documentation |

**Moving a vault that has files.** Change `.storage.env`, run `npm run deploy -- --move-storage`, and
then copy everything, for example with `rclone copy old: new:` followed by `rclone check old: new:
--one-way`. In this order nothing can arrive in the old bucket after you copied it. Until the copy is
done, older files do not open. Empty the old bucket afterwards.

## Automated pipeline

`.github/workflows/ci.yml` tests every pull request and every push to `main`. It deploys only after you
have turned that on:

1. Deploy once from your computer, and commit the `database_id` that this writes.
2. Create the environment `production` with yourself as required reviewer, limited to `main`.
3. Add `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` to that environment. The token needs only
   Workers Scripts, D1 and Workers R2 Storage: Edit, on this one account. A pipeline keeps the storage
   that you last deployed with.
4. Protect `main`: pull request, code owner review, passing checks.
5. Set the repository variable `DEPLOY_ENABLED` to `true`.

## Costs

Read from Cloudflare's documentation on 26 December 2026.

| Service | Free | One 3 MB photo | 1 GB of film |
| --- | --- | --- | --- |
| R2 storage | 10 GB-month | 3 MB | 1 GB |
| R2 writes (Class A) | 1 million a month | about 5 | about 245 |
| R2 reads (Class B) | 10 million a month | 1 to 3 per viewing | about 240 per full viewing |
| Worker requests | 100,000 a day | about 6 to store | about 245 to store or view |
| D1 | 5 million rows read, 100,000 written a day | a few dozen | several hundred |
| Static files, downloads, deletes | Free | | |

**Maximum that fits:** 9 GB, enforced by the app. That is around 3,000 photos of 3 MB, or very roughly
two hours of 1080p film. Storage runs out long before the request limits do: storing all 9 GB takes
under 20,000 writes.

**What happens at a limit.** Workers and D1 refuse requests until midnight UTC. R2 does not stop, it
bills. That is why `STORAGE_CAP_BYTES` refuses uploads beyond 9 GB, including what is still
uploading. Cloudflare's budget alerts only inform.

**Beyond the free tier** R2 costs $0.015 per GB-month, and $0.0185 for new subscriptions from
1 January 2027 and existing ones from 15 March 2027. 100 GB would be about $1.35, later $1.67, a
month. Raise `STORAGE_CAP_BYTES` and deploy.

With your own bucket, its provider's prices apply instead, and `STORAGE_CAP_BYTES` in `wrangler.jsonc`
should match what you want to pay for. Check what reading costs: many providers charge for downloads.

## Recovery

| What happened | What to do |
| --- | --- |
| Forgot the PIN, or ten wrong attempts | Recover, then 24 words, then a new PIN and passkey |
| Lost iPhone | Install on another device, use the words, choose "Remove all other devices". The old one is locked out at once |
| Deleted the app or cleared Safari | The same. The files are untouched |
| Lost the words, but the device still opens | Export everything now, then start a new vault |
| Lost **both** the device access and the words | **The files are gone.** No one can restore them |
| A bad deployment | `npx wrangler rollback` in `apps/api`, or deploy an earlier commit |
| Damaged database | `npx wrangler d1 time-travel restore obscura --timestamp=…`, up to 7 days back |
| Deleted bucket | Only your own copy helps |
| "Items are missing from the server" | Choose Check again. If they stay missing, restore the database or the bucket. Accept only what you can explain |

There is no backup of the bucket by default. To make one, export the database with `npx wrangler d1 export
obscura --remote --output=obscura.sql` and copy the bucket with any S3 tool, such as `rclone`. Both are
as unreadable as on the server. Neither is a replacement for the recovery phrase.

Write the words on paper and store them where the phone is not. Do not photograph them.
