# Tests and release status

## What the tests cover

| Suite | Tests | Covers |
| --- | --- | --- |
| `test:core` | 20 | Format, limits, hostile input, Argon2id against the reference, vectors by RustCrypto |
| `test:sdk` | 54 | Round trips, encrypting first, interruptions, tampering, rollback by the server, every unlock factor, recovery, ranges, bounded memory. Real API with local D1 and R2 |
| `test:api` | 63 | Sessions, PIN limits, ownership, races, storage cap, cleanup. Everything about storage runs twice, on R2 and on a simulated S3 provider that checks signatures |
| `test:e2e` | 31 in each engine, 9 on a small screen | Whole app: locking, restored pages, crash and network loss, viewer, accessibility, search for plaintext |
| `large` (`OBSCURA_LARGE=1`) | 1 | A 1 GB film: bounded memory, exact saved copy |
| `live` (`OBSCURA_LIVE=1`) | 1 | The round trip against the real deployment |

Browser tests run in Chromium and in Playwright's WebKit for Linux. WebKit is the engine of Safari,
**but this build is not iOS Safari**: media, memory limits, passkeys, the photo picker and app
switching differ. In WebKit a software passkey stands in for iCloud Keychain.

`scripts/e2e-webkit.sh` runs WebKit in Docker. Pictures of every screen are in
[`docs/screens`](screens), recordings in [`docs/recordings`](recordings). All media is synthetic.

The whole app also ran in Chromium against two real S3 servers over HTTPS, MinIO and SeaweedFS, without
R2: 10 of 10 tests on each. All 54 objects they held were sealed, and none looked like anything but
random bytes. To see whether the tests notice mistakes, we broke the new code in 24 ways. They caught
all but one, which only a browser can show and now has a browser test.

## Round trip

Import a photo and a film, lock at 35% of the upload, unlock, let it go on by itself, seek 12 times,
export both, compare SHA-256. All steps passed in these runs.

| | 1 GB, local, Chromium | 1 GB, local, WebKit |
| --- | --- | --- |
| Encrypting onto the device | 244 MB/s | 167 MB/s |
| Chunks not sent again | 84 of 240 | 87 of 240 |
| First frame | 129 ms | 133 ms |
| Median seek | 116 ms | 109 ms |
| Decrypted data held at most | 29.4 MB | 29.4 MB |
| Longest UI stall | 17 ms | 58 ms |

WebKit for Linux cannot open a 1 GB file from the picker in a `<video>`, so that film got no thumbnail.
It was stored, played and exported correctly.

## Benchmarks

Rust core against a TypeScript worker with the same Web Crypto calls. 64 MiB, 3 rounds, **on a Linux
desktop, not an iPhone**. MB/s, import / export.

| Chunk | Chromium, Rust | Chromium, TypeScript | WebKit, Rust | WebKit, TypeScript |
| --- | --- | --- | --- | --- |
| 1 MiB | 281 / 448 | 228 / 324 | 251 / 451 | 226 / 359 |
| **4 MiB** | **295 / 446** | 237 / 324 | **259 / 449** | 231 / 373 |
| 8 MiB | 294 / 425 | 237 / 318 | 247 / 436 | 228 / 368 |
| Argon2id, one PIN | 125 ms | 240 ms | 163 ms | 252 ms |

Rust stays because one implementation of the format can serve a native client too, and because
Argon2id is up to twice as fast. For hashing alone the gain would not justify it: the network is the limit. The core is 100 KB, 37 KB
compressed. The app is about 250 KB compressed in total.

## iPhone test

Needed: iOS 18.4 or later, a passcode, iCloud Keychain on. Use only synthetic media. Do everything
twice: **once in Safari, once from the Home Screen.** Those are separate, so the second one joins with
the recovery phrase.

**The round trip**

- [ ] Create the vault. Write down whether the passkey asks once or twice.
- [ ] Settings, Test this device, 72 MB, then 1 GB. All steps pass. Copy the report.
- [ ] Run the benchmark in the same place.
- [ ] Import a photo and a long film of your own making from Photos. Save both and compare them.
- [ ] During an import: switch apps, lock the phone, turn on airplane mode, and swipe the app away.
      At the next unlock the upload goes on by itself. Only a file that was not encrypted yet has to be
      chosen again.
- [ ] Import in airplane mode. The item opens at once, and uploads after the connection is back.
- [ ] Import the 1 GB film with little free space. The app says so instead of failing silently.

**Locking**

- [ ] Open a photo, go to the app switcher. The picture shows the cover, not the photo.
- [ ] The same with a film playing, from Control Center, and with the side button.
- [ ] After a lock, swipe from the left and the right edge in Safari. No old picture appears.
- [ ] The photo picker and the share sheet do not leave the app stuck.

**Feel**

- [ ] Pinch and double tap to zoom, photos and films. Drag sideways, then higher for finer steps.
- [ ] Full screen, lock the screen, try every gesture, hold the moon to leave.
- [ ] Ticks on the keypad, timeline and moon feel right and not too many.
- [ ] Rotation, large text, reduced motion, keyboard over the recovery phrase.
- [ ] A film loops without a gap. Sound follows the silent switch as you expect.

**Limits**

- [ ] Save a film above 300 MB, which is streamed. It plays from Files.
- [ ] A long film for 10 minutes. The app does not reload.
- [ ] Recover on a second device and remove the first one.

## Release checklist

| Requirement | Status |
| --- | --- |
| Works in Safari and as an installed app on an iPhone | **Open** |
| Device models, iOS versions and results recorded | **Open** |
| Identical exports after interruptions and recovery | Passes in desktop engines |
| Damaged chunks and unauthorized access refused | Passes |
| No plaintext in network, storage, logs, restored screens | Passes. Freed browser memory is an exception, see [limits](threat-model.md#limits-of-a-web-app) |
| Bounded memory for large films, benchmarks | Passes on desktop. iPhone figures **open** |
| Screens reviewed on large and small sizes | Done in WebKit for Linux |
| Deployment, free tier and recovery documented | Done. Rate limit for the address **open** |
| Independent review of keys, format and client delivery | AI reviews done. Professional review **open** |
| Format version 1 frozen | **Open**, after the two points above |

Until the open points are closed: synthetic media only, and no work on folders, renaming, moving,
multi-select or a larger gallery.
