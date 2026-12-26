# Architecture

```
 iPhone: Safari or Home Screen app                         Cloudflare
┌──────────────────────────────────────────────┐        ┌─────────────────────┐
│ Page            React. Shows decrypted media │        │ Static assets       │
│   │ messages    Never sees a vault key       │        │   the public app    │
│   ▼                                          │        ├─────────────────────┤
│ Vault worker    keys, uploads, decryption    │ HTTPS  │ Worker   /api/*     │
│   ├ Rust core   format, hashes, manifests    │◄──────►│   sessions, limits  │
│   ├ Web Crypto  AES-GCM, HKDF, HMAC          │ cipher-│   └ D1  verifiers,  │
│   ├ Outbox      encrypted, not yet uploaded  │ text   │         records     │
│   └ KDF worker  Argon2id, ends after one PIN │        └─────────┬───────────┘
│   ▲                                          │                  │ binding or HTTPS
│ Service worker  answers <video> with bytes   │        ┌─────────▼───────────┐
│                 the vault worker decrypted   │        │ R2 or any S3 bucket │
└──────────────────────────────────────────────┘        │   chunks (private)  │
                                                        └─────────────────────┘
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

**The bucket** is reached by the server only. The app never learns its address or its key.

## Import: encrypt first

1. The worker creates a random file key, wraps it with the vault key, and notes the import in the
   outbox: an IndexedDB database that holds ciphertext, random ids and checksums, nothing else.
2. The page reads dimensions and draws a thumbnail.
3. Each chunk is hashed, padded, encrypted and written to the outbox, then manifest, thumbnail and
   the finished record. **Nothing has been sent so far.** The item appears in the library and can be
   viewed and exported. A small mark shows that it exists on this device only.
4. The uploader sends the parts, up to four at a time. It works from the outbox alone and has no
   access to a key, so a mistake in it can only send ciphertext.
5. The server claims each name together with its SHA-256 checksum in D1 before it stores the object,
   and the storage verifies that checksum. A name can never get a second content.
6. When every part is confirmed, the record is published, and only then does the copy on the device
   go.

After a lock, a crash or a lost connection the upload goes on by itself at the next unlock and sends
only what is missing. If the app ends **during step 3**, the original has to be chosen again, because a
web app cannot keep access to it. That import is listed by name.

Uploads pause while the vault is locked. The uploader would not need it open, but the server asks for
an unlocked session.

## Noticing changes on the server

Each device keeps an encrypted memory of the records it has seen, and of those deleted. Whenever it
loads the library it compares. A file that is gone without a proof of deletion is reported as missing.
A deleted one that is listed again is reported and not shown. The proof is the record itself, sealed
again as empty under the next revision, which only a holder of the vault key can do. See the
[limits](threat-model.md#omission-and-rollback).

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
| Encrypt first, then upload          | The original is read once. After that nothing depends on the network, the photo picker or an open vault                   |
| Outbox in IndexedDB, not OPFS       | As fast in our measurements (above 400 MB/s), and it also works in private windows, where WebKit has no OPFS              |
| Four S3 operations and no extras    | Works with any provider. Immutability and progress are kept in D1, not in features that differ                            |
| Session token in worker memory      | No cookie to steal or replay, and it disappears with the lock                                                             |
| React Query only for storage status | Keys, PINs and media stay out of query state                                                                              |
| Own viewer                          | iPhone offers no full screen for anything but the system video player, which would take the film out of the app's control |

Folders, renaming, moving, multi-select and a virtualized gallery are deliberately not built. The
brief asks for the round trip to pass on an iPhone first.
