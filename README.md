[![Obscura, a private photo and video vault for iPhone](assets/og-card.jpg)](docs/architecture.md)

[![CI](https://github.com/miikaok/obscura/actions/workflows/ci.yml/badge.svg)](https://github.com/miikaok/obscura/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)

# Obscura

**A private photo and video vault for one person, built for iPhone Safari and the Home Screen.**

Obscura encrypts photos and videos on your device first, and only then uploads them: to your own Cloudflare account, or to any S3-compatible bucket you choose. The server holds only ciphertext, and opening the vault takes your PIN, your passkey and the enrolled browser together, or your recovery phrase.

**[Architecture](docs/architecture.md)** · [Cryptography](docs/cryptography.md) · [File format](docs/format.md) · [Threat model](docs/threat-model.md)

> [!WARNING]
> **Do not store real files yet.** Obscura passes its full round trip in desktop Chromium and in WebKit for Linux, but has not been tested on a physical iPhone, and no professional has audited it. The file format may still change. See the [release checklist](docs/testing.md#release-checklist).

<p align="center">
  <img src="docs/screens/webkit/17-locked.png" width="24%" alt="Lock screen with a PIN keypad below a dark moon">
  <img src="docs/screens/webkit/11-library.png" width="24%" alt="Library with photo and video thumbnails">
  <img src="docs/screens/webkit/12-viewer.png" width="24%" alt="A photo in the viewer">
  <img src="docs/screens/webkit/x05-video.png" width="24%" alt="A film with its timeline">
</p>

All media in this repository is synthetic. There are also [recordings](docs/recordings) of the whole flow.

## What it does

| Area | Covered |
| --- | --- |
| **Encrypt first** | An import is encrypted onto the device before anything is sent. It can be viewed at once, also offline |
| **Upload** | Goes on by itself after a lock, a crash or a lost connection, without the original and without any key |
| **Viewing** | Pinch to zoom, looping films, scrubbing that gets finer the higher you drag, fullscreen and a screen lock |
| **Seeking** | Only the 4 MiB chunks a moment needs are fetched and decrypted, so large films stay light on memory |
| **Export** | Originals come back byte for byte, checked with SHA-256 |
| **Tamper check** | The app notices when the server hides a file or brings back a deleted one |
| **Locking** | On leaving the app, after two minutes without a touch, or by hand |
| **Recovery** | 24 words restore the vault on a new device and can lock out a lost one |

Folders, renaming, moving and multi-select are not built yet. Other file types are refused on purpose.

## Why Obscura

- **Your storage, your keys.** A copy of the database and the bucket is not enough to open the vault, or to test PINs offline. The bucket alone holds nothing that a password protects: every file has its own random 256-bit key, which is never stored there.
- **Nothing readable on disk.** Media, thumbnails and names are decrypted in memory only and dropped when the vault locks.
- **No home-made ciphers.** AES-256-GCM, HKDF and HMAC come from Web Crypto, Argon2id from RustCrypto. How they are combined is [documented](docs/cryptography.md), with [test vectors](vectors/obs-v1.json).
- **No trackers.** No analytics, no third-party code at run time, and a strict Content Security Policy.
- **Free to run.** It fits Cloudflare's free tier and refuses uploads before storage starts to cost money.
- **Honest about its limits.** A web app cannot fully erase memory, and whoever controls the hosting controls the code. The [threat model](docs/threat-model.md) says what that means.

## Get started

You need Node 22.18 or later and [rustup](https://rustup.rs), which reads the compiler version from the repository.

```bash
git clone https://github.com/miikaok/obscura.git && cd obscura
npm ci --ignore-scripts
npm run build
npm run dev
```

Open <http://localhost:8787> and create a vault with the setup code `local-setup-code`.

| I want to | Go to |
| --- | --- |
| Run my own vault on Cloudflare | [Deploying](docs/deploying.md) |
| Keep the files at another provider | [Your own bucket](docs/deploying.md#your-own-bucket) |
| Know what it costs | [Costs](docs/deploying.md#costs) |
| Get back in after losing a phone or PIN | [Recovery](docs/deploying.md#recovery) |
| Test it on an iPhone | [iPhone test](docs/testing.md#iphone-test) |
| Know what ten wrong PINs do, and what they do not | [The PIN limit](docs/pin-limit.md) |
| Understand how the keys work | [Keys and cryptography](docs/cryptography.md) |
| Read the encrypted files with other software | [File format](docs/format.md) |
| See what reviews have found | [Security reviews](docs/reviews.md) |

**Packages:** [`crates/obscura-core`](crates/obscura-core) defines the format in Rust, [`packages/sdk`](packages/sdk) holds the keys in a worker, [`apps/web`](apps/web) is the app, and [`apps/api`](apps/api) is the Cloudflare Worker.

## Contributing

Issues and pull requests are welcome. Results from the [iPhone test](docs/testing.md#iphone-test) help most right now.

```bash
npm run lint && npm run typecheck
npm run test:core && npm run test:sdk && npm run test:api
npm run test:e2e
```

On systems without Playwright's WebKit libraries, `scripts/e2e-webkit.sh` runs those tests in Docker. Use synthetic media in tests, screenshots and bug reports.

## Security

If you believe you have found a vulnerability, [report it privately](https://github.com/miikaok/obscura/security/advisories/new) rather than opening a public issue. Never include real media, a PIN or a recovery phrase.

## License

Copyright 2026 Miika Oja-Kaukola

Licensed under the Apache License, Version 2.0. See [LICENSE](./LICENSE) for details.
