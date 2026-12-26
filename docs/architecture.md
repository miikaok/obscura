# Architecture

```
 iPhone: Safari or Home Screen app                         Cloudflare
┌──────────────────────────────────────────────┐        ┌─────────────────────┐
│ Page            React. Shows decrypted media │        │ Static assets       │
│   │ messages    Never sees a vault key       │        │   the public app    │
│   ▼                                          │        ├─────────────────────┤
│ Vault worker    keys, uploads, decryption    │ HTTPS  │ Worker   /api/*     │
│   ├ Rust core   format, hashes, manifests    │◄──────►│   sessions, limits  │
│   ├ Web Crypto  AES-GCM, HKDF, HMAC          │ cipher-│   ├ D1  verifiers,  │
│   └ KDF worker  Argon2id, ends after one PIN │ text   │   │     records     │
│   ▲                                          │        │   └ R2  chunks      │
│ Service worker  answers <video> with bytes   │        │        (private)    │
│                 the vault worker decrypted   │        └─────────────────────┘
└──────────────────────────────────────────────┘
```

## Who does what

**The page** handles the interface and the passkey prompt, because WebAuthn exists only there. The
passkey output is transferred to the worker at once, which empties the page's copy. The page
receives names, thumbnails and decrypted media, but never a vault or file key.

**The vault worker** holds the keys as non-extractable `CryptoKey` objects. Locking terminates it.

**The Rust core** decides what is encrypted with which nonce and associated data, hashes the
original, compresses where it helps, and parses manifests and records. It does no networking and
no AES. A film never passes through it as a whole: each 4 MiB chunk is hashed and released.

**The service worker** caches the public app and turns a film into something `<video>` can seek in.
The player asks for a byte range at a random address, the service worker asks the vault worker, and
that one fetches, checks and decrypts only the chunks concerned. No vault response is cached.

**The server** checks a session on every request, including each chunk. It enforces the storage cap
and the limit on PIN attempts. It cannot read anything it stores.

## Import

1. The page reads dimensions and draws a thumbnail.
2. The worker creates a random file key, wraps it with the vault key, and registers the upload.
3. Each chunk is hashed, padded, encrypted and sent. Up to four are in flight. The nonce comes from
   the content, so a retry after a failure produces the same bytes.
4. The server stores each object with its SHA-256 checksum and refuses to overwrite it.
5. The encrypted manifest and thumbnail follow, then the record is published. Until then the file
   does not exist for the library.

After a lock or crash the chunk hashes on the server tell the worker which chunks it can skip. The
user chooses the same file again, because a web app cannot keep access to it. A different file is
detected by its content.

## Locking

Leaving the app, two minutes without a touch, or the lock button start the same synchronous
sequence. The cover goes up, media stops, the worker is terminated, blob URLs are revoked, the
screen is replaced and rendered twice to push the old one out of React's memory, and the history
entries are dropped. The server session is ended with a request that survives the page. Results that
arrive late belong to a worker that no longer exists, and a vault that finishes opening while the
app is hidden is closed again.

Uploads and playback postpone the inactivity lock, but never beyond 30 minutes.

## Choices

| Choice                              | Reason                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Workers, D1 and R2       | No fee for downloads, private buckets by default, and a free tier that fits a personal vault                              |
| Chunks as separate objects          | Resuming and seeking need no multipart state on the server                                                                |
| 4 MiB chunks                        | 1, 4 and 8 MiB are equally fast, see [benchmarks](testing.md#benchmarks). 4 MiB keeps requests low and seeks short        |
| Session token in worker memory      | No cookie to steal or replay, and it disappears with the lock                                                             |
| React Query only for storage status | Keys, PINs and media stay out of query state                                                                              |
| Own viewer                          | iPhone offers no full screen for anything but the system video player, which would take the film out of the app's control |

Folders, renaming, moving, multi-select and a virtualized gallery are deliberately not built. The
brief asks for the round trip to pass on an iPhone first.
