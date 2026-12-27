# Tests and release status

## What the tests cover

| Suite | Tests | Covers |
| --- | --- | --- |
| `test:core` | 20 | Format, limits, hostile input, Argon2id against the reference, vectors by RustCrypto |
| `test:sdk` | 145 | Round trips, encrypting first, interruptions, races between devices and windows, a dishonest storage, every unlock factor, the PIN limit, recovery, ranges, bounded memory. The storage is a simulated S3 provider that checks signatures. Vaults on the device only: no request at all, backups, damaged and incomplete files, restore, adding a bucket |
| `test:e2e` | About 40 in each engine, 10 on a small screen | Whole app: locking, restored pages, crash and network loss, viewer, accessibility, search for plaintext |
| `large` (`OBSCURA_LARGE=1`) | 2 | A 1 GB film: bounded memory, exact saved copy. Backup, check and restore of a 1 GB vault on the device only |
| `live` (`OBSCURA_LIVE=1`) | 1 | The round trip with a real bucket, which has to be empty |

Browser tests run in Chromium and in Playwright's WebKit for Linux. WebKit is the engine of Safari,
**but this build is not iOS Safari**: media, memory limits, passkeys, the photo picker and app
switching differ. In WebKit a software passkey stands in for iCloud Keychain.

`scripts/e2e-webkit.sh` runs WebKit in Docker. Pictures of every screen are in
[`docs/screens`](screens), recordings in [`docs/recordings`](recordings). All media is synthetic.

The `live` test also passed in both engines against two real S3 servers on this computer, MinIO and
SeaweedFS. To see whether the tests notice mistakes, we broke the code for storage, races and the PIN limit in
24 ways. The tests caught 22. One of the others was code that was not needed and is gone, the other a
second safeguard for a case that is already handled.

For vaults on the device only and their backups we did the same in 66 ways. The tests caught 53. Ten of the others
showed gaps in the tests, which are closed, and one a line that was not needed and is gone. The last two do not matter,
because another check gives the same result.

To run it with a bucket of your own: `node scripts/dev.mjs --bucket http://localhost:9000/my-bucket`, then
the command at the top of [`live.spec.ts`](../tests/e2e/live.spec.ts).

## Round trip

Import a photo and a film, lock at 35% of the upload, unlock, let it go on by itself, seek 12 times,
export both, compare SHA-256. All steps passed in these runs.

| | 1 GB, local, Chromium | 1 GB, local, WebKit |
| --- | --- | --- |
| Encrypting onto the device | 161 MB/s | 93 MB/s |
| Chunks not sent again | 84 of 240 | 84 of 240 |
| First frame | 113 ms | 151 ms |
| Median seek | 100 ms | 117 ms |
| Decrypted data held at most | 29.4 MB | 29.4 MB |
| Longest UI stall | 17 ms | 74 ms |

Both ran at the same time as other tests. Alone, encrypting reached 244 and 167 MB/s.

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

**27 December 2026, first run on a real iPhone, from the Home Screen:** creating a vault on the device,
importing six photos and showing their thumbnails works. *Test this device* passed with the 1 GB film,
in a vault on the device only. iOS version by the browser's own report: 27.2, screen 430 by 932 points.

| 1 GB on that iPhone | |
| --- | --- |
| Encrypting onto the device | 153 MB/s |
| Lock and unlock in between | Everything still there, no UI stall |
| First frame | 159 ms |
| 12 seeks, right frame each time | Median 83 ms, slowest 583 ms |
| Reading and hashing the whole film | 342 MB/s |
| Decrypted data held at most | 29.4 MB |
| Photo and film after decryption | Identical, byte for byte |

Not covered by that run: a copy saved to Files, backups, a storage bucket, Safari itself, and the
benchmark. What is not ticked below is still open.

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

- [ ] A photo of 12 and one of 48 megapixels open without a stutter.
- [ ] Pinch and double tap to zoom, photos and films. Drag sideways, then higher for finer steps.
- [ ] Full screen, zoom in, lock the screen, try every gesture, turn the phone. Nothing moves the picture.
      Hold the moon to leave.
- [ ] Ticks on the keypad, timeline and moon feel right and not too many.
- [ ] Rotation, large text, reduced motion, keyboard over the recovery phrase.
- [ ] No title or button is blurred at the top, in the library, the viewer and the setup steps. iOS decides
      this by how the icon was added: check one from before 27 December 2026 (translucent status bar, so the
      app keeps 44 points clear) and a new one (plain status bar, no blur at all). Only a new icon also
      reaches the bottom of the screen
      ([WebKit bug 313800](https://bugs.webkit.org/show_bug.cgi?id=313800)).
- [ ] A film loops without a gap. Sound follows the silent switch as you expect.

**A vault on this device only** (from the Home Screen)

- [ ] Create one with *Only on this device*. Settings says that iOS keeps the data.
- [ ] Back up a few photos. The share sheet offers *Save to Files* for the `.tar` file. Choose it again: it counts.
- [ ] Back up more than 300 MB, which is downloaded instead. The file arrives complete, and the check accepts it.
- [ ] Restore that file on a second device, or after deleting the vault, with the 24 words.
- [ ] Restart the phone, and come back after a week. Everything is still there.
- [ ] Fill the phone until iOS warns about space. Everything is still there.
- [ ] Remove the app from the Home Screen and add it again. Write down whether the vault survived.

**Limits**

- [ ] Save a film above 300 MB, which is streamed. It plays from Files.
- [ ] A long film for 10 minutes. The app does not reload.
- [ ] Recover on a second device, then delete the storage key of the first one at the provider. The
      first one can no longer load or store anything.
- [ ] Ten wrong PINs. The app forgets the vault, and the words bring it back.

## Release checklist

| Requirement | Status |
| --- | --- |
| Works in Safari and as an installed app on an iPhone | 1 GB passed in the installed app, vault on the device. Safari and a storage bucket **open** |
| Device models, iOS versions and results recorded | [One run](#iphone-test). Exact model **open** |
| Identical exports after interruptions and recovery | Passes in desktop engines |
| Damaged chunks refused, no access without the storage key | Passes |
| No plaintext in network, storage, logs, restored screens | Passes. Freed browser memory is an exception, see [limits](threat-model.md#limits-of-a-web-app) |
| Bounded memory for large films, benchmarks | Memory passes on desktop and on an iPhone. iPhone benchmark **open** |
| Screens reviewed on large and small sizes | Done in WebKit for Linux |
| Deployment, free tier and recovery documented | Done |
| Independent review of keys, format and client delivery | AI reviews done. Professional review **open** |
| Format version 1 frozen | **Open**, after the two points above |

Until the open points are closed: synthetic media only, and no work on folders, renaming, moving,
multi-select or a larger gallery.
