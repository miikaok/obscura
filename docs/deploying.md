# Deploying, costs and recovery

Every deployment is one private vault: static files on your own Cloudflare account, and a bucket for the
encrypted files. Keep its address to yourself. It is not a secret, but nobody else has a reason to
know it.

## Before you store anything real

1. **Run the [iPhone test](testing.md#iphone-test).**
2. **Decide on the address.** Passkeys and the device key belong to one address, so after a move every
   device has to use the recovery phrase once. Files stay.
3. **Protect the accounts** at Cloudflare and at your storage provider with a passkey. The first can
   replace the app, the second can delete your files.
4. **Prepare for deletion.** A storage key that can delete can delete everything. Keep a
   [copy of the bucket](#a-second-copy).

## Set up from scratch

```sh
git clone https://github.com/miikaok/obscura.git && cd obscura
npm ci --ignore-scripts
npx wrangler login
npm run deploy
```

The first run creates a private R2 bucket, writes its address to `.storage.env`, and allows only your
app to use it (CORS). It stops if a bucket or app with these names exists. R2 has to be enabled once in
the dashboard, which asks for a payment method even for the free tier.

Every run builds, runs lint, type checks and the unit suites, deploys, and then compares each served
file with the build.

**Create a storage key.** In the Cloudflare dashboard: R2, Manage API tokens, Create API token, *Object
Read & Write*, only for the bucket `obscura-vault`. You get an access key ID and a secret access key.
Make one for each device, so that you can lock out one alone.

Then, on the iPhone: open the address in Safari, choose Share and Add to Home Screen, open Obscura
from there, and create the vault with that key.

## Another storage provider

Any provider with an S3-compatible API works, as long as it lets you set CORS rules.

1. Create a **private** bucket and a key that can read, write, list and delete in this bucket only.
2. Copy `.storage.env.example` to `.storage.env` and fill in the HTTPS address of the bucket. Git
   ignores that file.
3. `npm run deploy`. At the end it prints the CORS rules that your bucket still needs.
4. `node scripts/check-storage.mjs https://your-app` tries the bucket out with the code the app uses.
   It needs a key in `.storage.env` for this one time. It stops if the bucket is public or does not
   verify what it receives, and tells you if it keeps old versions.

| Provider | Address | Note |
| --- | --- | --- |
| Cloudflare R2 | `https://ACCOUNT.r2.cloudflarestorage.com/BUCKET` | |
| Amazon S3 | `https://BUCKET.s3.REGION.amazonaws.com` | |
| Backblaze B2 | `https://s3.REGION.backblazeb2.com/BUCKET` | Keeps old versions by default |
| Google Cloud Storage | `https://storage.googleapis.com/BUCKET` | Needs an HMAC key |
| MinIO, SeaweedFS | `https://your-host/BUCKET` | Tested on 26 December 2026. Providers without a note about tests follow their documentation |

**Moving a vault that has files.** Lock Obscura on every device and leave it locked. Copy everything, for
example with `rclone copy old: new:` and `rclone check old: new:`. Then change `.storage.env`, deploy,
and use the recovery phrase on each device with a key for the new bucket. Empty the old bucket last.

## Automated pipeline

`.github/workflows/ci.yml` tests every pull request and every push to `main`. It deploys only after you
have turned that on:

1. Deploy once from your computer. The pipeline does not create buckets or CORS rules.
2. Create the environment `production` with yourself as required reviewer, limited to `main`.
3. Add the secrets `STORAGE_URL`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` to that environment,
   and `STORAGE_REGION` if you use one. The token needs only Workers Scripts: Edit, on this one account.
   The variable `STORAGE_CAP_BYTES` sets the limit.
4. Protect `main`: pull request, code owner review, passing checks.
5. Set the repository variable `DEPLOY_ENABLED` to `true`.

The storage key is never part of a deployment.

## Costs

Read from Cloudflare's documentation on 26 December 2026.

| Service | Free | One 3 MB photo | 1 GB of film |
| --- | --- | --- | --- |
| R2 storage | 10 GB-month | 3 MB | 1 GB |
| R2 writes and lists (Class A) | 1 million a month | about 8 | about 250 |
| R2 reads (Class B) | 10 million a month | 1 to 3 per viewing | about 240 per full viewing |
| The app itself, downloads, deletes | Free | | |

**Maximum that fits:** 9 GB. That is around 3,000 photos of 3 MB, or very roughly two hours of 1080p
film. Storage runs out long before the request limits do.

**What happens at a limit.** R2 does not stop, it bills. That is why the app refuses imports beyond
`STORAGE_CAP_BYTES`. **Only the app does that**: two devices at the same moment can go over it, and so can
whoever has a storage key. Cloudflare's budget alerts only inform.

**Beyond the free tier** R2 costs $0.015 per GB-month, and $0.0185 for new subscriptions from
1 January 2027 and existing ones from 15 March 2027. 100 GB would be about $1.35, later $1.67, a
month. Raise `STORAGE_CAP_BYTES` in `.storage.env` and deploy.

At another provider its prices apply instead. Check what reading costs: many charge for downloads.

## Recovery

| What happened | What to do |
| --- | --- |
| Forgot the PIN, or ten wrong attempts | Recover, then a storage key, the 24 words, and a new PIN and passkey |
| Lost iPhone | **Delete its storage key at the provider.** Then install on another device and use the words |
| Deleted the app or cleared Safari | Recover. The files are untouched, except imports that were not uploaded yet |
| The storage key expired or was deleted | Settings, Replace the storage key. The vault still opens |
| Lost the words, but the device still opens | Export everything now, then start a new vault |
| Lost a device with a [vault of its own](on-this-device.md) | Recover from the backup files. Without them, **the files are gone** |
| Lost **both** the device access and the words | **The files are gone.** No one can restore them |
| A bad deployment | `npx wrangler rollback`, or deploy an earlier commit |
| Deleted bucket or files | Only your own copy helps |
| "Items are missing from the storage" | Choose Check again. If they stay missing, restore your copy. Accept only what you can explain |

Write the words on paper and store them where the phone is not. Do not photograph them.

### A second copy

There is none by default. Copy the bucket with any S3 tool, for example `rclone copy vault: backup:`. The
copy is as unreadable as the original, and it needs the same recovery phrase. Use `copy` and not `sync`,
which would delete from the copy as well.

Old versions, if your provider can keep them, protect against a stolen storage key too. The price is
that deleted files stay there, encrypted, for as long as you set.
