# Architecture

Obscura has **no server of its own**. The app is a set of static files, and it talks directly to a
storage bucket that you own. A vault can also be [kept on the device only](on-this-device.md). The right side of
this picture is then never used.

```
 iPhone: Safari or Home Screen app
┌──────────────────────────────────────────────┐        ┌─────────────────────┐
│ Page            React. Shows decrypted media │  HTTPS │ Static files        │
│   │ messages    Never sees a vault key       │◄───────│   the public app    │
│   ▼                                          │        └─────────────────────┘
│ Vault worker    keys, uploads, decryption    │
│   ├ Rust core   format, hashes, manifests    │        ┌─────────────────────┐
│   ├ Web Crypto  AES-GCM, HKDF, HMAC          │ cipher-│ Your bucket         │
│   ├ Outbox      encrypted, not yet uploaded  │ text   │   R2 or any other   │
│   └ KDF worker  Argon2id, ends after one PIN │◄──────►│   that speaks S3    │
│   ▲                                          │        │   (private)         │
│ Service worker  answers <video> with bytes   │        └─────────────────────┘
│                 the vault worker decrypted   │
└──────────────────────────────────────────────┘
```

## Who does what

**The page** handles the interface and the passkey prompt, because WebAuthn exists only there. The
passkey output is transferred to the worker at once, which empties the page's copy. The page
receives names, thumbnails and decrypted media, but never a vault or file key.

**The vault worker** holds the keys as non-extractable `CryptoKey` objects, checks the PIN, and signs
the requests to the bucket. Locking terminates it.

**The Rust core** decides what is encrypted with which nonce and associated data, hashes the
original, compresses where it helps, and parses manifests and records. It does no networking and
no AES. A film never passes through it as a whole: each 4 MiB chunk is hashed and released.

**The service worker** caches the public app and turns a film into something `<video>` can seek in.
The player asks for a byte range at a random address, the service worker asks the vault worker, and
that one fetches, checks and decrypts only the chunks concerned. Nothing from the vault is cached.

**The bucket** stores ciphertext under random names. It checks the storage key on every request and
the SHA-256 checksum of everything it receives. It knows nothing about PINs, devices or limits.

## The storage key

Each device gets a storage key of its own, created at the provider for this one bucket. You enter it
once. After that it lies in the browser's storage, encrypted with the vault, so a locked phone does not
reveal it. It cannot decrypt anything, but it can read ciphertext and, unless you choose otherwise,
delete. **Deleting that key at the provider is how you lock out a lost phone.**

## Import: encrypt first

1. The worker creates a random file key, wraps it with the vault key, and notes the import in the
   outbox: an IndexedDB database that holds ciphertext, random ids and checksums, nothing else.
2. The page reads dimensions and draws a thumbnail.
3. Each chunk is hashed, padded, encrypted and written to the outbox, then manifest, thumbnail and
   the finished record. **Nothing has been sent so far.** The item appears in the library and can be
   viewed and exported. A small mark shows that it exists on this device only.
4. The uploader sends a draft of the record and then the parts, up to four at a time. It works from the
   outbox alone and has no vault or file key, so a mistake in it can only send ciphertext.
5. It lists what arrived and compares names and sizes. Then it writes the published record, and reads
   that back. Only then does the copy on the device go.

After a lock, a crash or a lost connection the upload goes on by itself at the next unlock and sends
only what is missing. If the app ends **during step 3**, the original has to be chosen again, because a
web app cannot keep access to it. That import is listed by name.

Uploads pause while the vault is locked, because the storage key is locked away with it.

**In a vault on the device only, step 3 is the last one.** The outbox is then the storage, and stays. That is why a
bucket can be added later: the uploads simply begin. Backups are written from the outbox too, without decrypting
anything.

## Several devices without a referee

Nobody decides who came first, so no object is ever changed. Each statement about an item is an
object of its own, sealed with the vault key:

| Statement | Written | Meaning |
| --- | --- | --- |
| Draft | Before the parts | An import is under way. Another device can name it |
| Published | After all parts are there | The item exists |
| Deleted | When you delete it | Final, whatever else is there |
| Cancelled | When you give up an unfinished import | Ends it, unless it was published |

The app removes parts only after it has opened a valid statement that allows it, and never takes a
cancellation back. If one device publishes an import in the same moment as another one cancels it, the
first one sees the cancellation, still has its encrypted copy, and stores the item again under a new name.

Two windows on one phone share the outbox. Each upload is claimed by one of them, and an entry is
removed only if it is still in the state that the window believes it to be in.

## Noticing changes in the storage

Each device keeps an encrypted memory of the records it has seen, and of those deleted. Whenever it
loads the library it compares. A file that is gone without a proof of deletion is reported as missing.
A deleted one that is listed again is reported and not shown. See the
[limits](threat-model.md#omission-and-rollback).

## Locking

Leaving the app, two minutes without a touch, or the lock button start the same synchronous
sequence. The cover goes up, media stops, the worker is terminated, blob URLs are revoked, the
screen is replaced and rendered twice to push the old one out of React's memory, and the history
entries are dropped. Results that arrive late belong to a worker that no longer exists, and a vault
that finishes opening while the app is hidden is closed again.

Uploads and playback postpone the inactivity lock, but never beyond 30 minutes.

## Choices

| Choice | Reason |
| --- | --- |
| No server | Nothing to break into, keep up to date or pay for. What a server could do for the PIN limit did not hold against whoever controls that server, see [the PIN limit](pin-limit.md) |
| Four S3 operations and no extras | Get, put, list and delete work with any provider |
| Chunks as separate objects | Resuming and seeking need no multipart state |
| 4 MiB chunks | 1, 4 and 8 MiB are equally fast, see [benchmarks](testing.md#benchmarks). 4 MiB keeps requests low and seeks short |
| Encrypt first, then upload | The original is read once. After that nothing depends on the network, the photo picker or an open vault |
| Outbox in IndexedDB, not OPFS | As fast in our measurements (above 400 MB/s), and it also works in private windows, where WebKit has no OPFS |
| React Query only for storage status | Keys, PINs and media stay out of query state |
| Own viewer | iPhone offers no full screen for anything but the system video player, which would take the film out of the app's control |

Folders, renaming, moving, multi-select and a virtualized gallery are deliberately not built. The
brief asks for the round trip to pass on an iPhone first.
