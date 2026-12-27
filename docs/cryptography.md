# Keys and cryptography

No algorithm here is our own. Web Crypto provides AES-256-GCM, HKDF-SHA-256, HMAC-SHA-256 and
SHA-256. The RustCrypto `argon2` crate provides Argon2id (64 MiB, 3 passes, 1 lane), checked against
the reference implementation. How they are combined is ours, and that is what needs an audit.

## Key hierarchy

```
recovery phrase (24 words, 256 bits) ──HKDF──► recovery wrap key ──┐
                                                                   ├─► vault key (random, 256 bits)
PIN ─Argon2id─► + device key ─HMAC─► bound PIN ─┐                  │     ├─HKDF─► record key, memory key,
passkey PRF output (256 bits) ──────────────────┼─HKDF─► device ───┘     │        storage access key
                                                         wrap key        └─HKDF─► file wrap key
                                                                                     │
                                                                      file key (random, one per file)
                                                                        └─HKDF─► chunk, manifest,
                                                                                 thumbnail, nonce keys
```

| Secret | Where it is | Who can use it |
| --- | --- | --- |
| PIN | Memory only while typed and stretched | You |
| Device key | This browser's IndexedDB, not extractable by script | Code of this origin, on this device |
| Passkey PRF output | Evaluated by the system after Face ID, Touch ID or passcode | Any device your passkey syncs to |
| Wrapped vault key | IndexedDB (device copy). Recovery copy: bucket, or IndexedDB and every backup file of a [vault on this device only](on-this-device.md) | Whoever has all factors, or the phrase |
| Storage key | IndexedDB, encrypted with the vault. The provider knows it too | The open vault. It decrypts nothing |
| Recovery phrase | On paper | Whoever holds it and has the bucket, a backup file, or the storage of a vault on this device only. Nothing else is needed |

**The passkey is not device-bound.** iCloud Keychain syncs it. The device key is what ties an
enrollment to one browser, and it is protected by the browser, not by hardware.

## Unlocking

Everything happens on the device. Unlocking works without a connection.

1. The passkey evaluates its PRF after Face ID, Touch ID or the passcode.
2. The worker counts the attempt as failed and stores that, before it looks at the PIN.
3. It computes `bound PIN = HMAC(device key, label ‖ enrollment ‖ Argon2id(PIN))` and derives the device
   wrap key from bound PIN and PRF output.
4. It tries to unwrap the vault key into a key object that script cannot export. AES-GCM refuses a wrong
   key, so nothing else has to say whether the PIN was right.
5. If it worked, the count is set back to zero, and the storage key is decrypted.

After the 5th to 9th failure you wait 1, 5, 15, 60 and 240 minutes. The 10th deletes the enrollment, and
only the recovery phrase helps. **Whoever can write the browser's storage can undo both.** See
[the PIN limit](pin-limit.md).

The passkey's signature is not checked. It would prove something to a server. Here the PRF output itself
is what is needed: 256 bits that nobody can guess or replace.

## What an attacker can do with copies

| They have | Can they test PINs offline? | Can they open the vault? |
| --- | --- | --- |
| **Bucket**, or a backup file | No, nothing in it depends on a PIN | No |
| Bucket and storage key | No | No, but they can delete |
| Browser storage, and use of the device key | No, the PRF output is missing | No |
| Passkey, for example through your Apple account | No, the device key is missing | No |
| Browser storage, device key and passkey | **Yes.** Six digits last hours at most | Yes |
| Recovery phrase, and the bucket, a storage key, a backup file, or the browser storage of a vault on this device only | Not needed | **Yes** |

## Why the bucket can be anywhere

The bucket holds chunks, manifests, thumbnails, records, and the vault key wrapped by the recovery
phrase. The phrase is 256 random bits, and all other keys are random or derived from random keys. So
whoever has the whole bucket has no password to guess and no public key to break. What remains is
guessing 256 random bits. **No practical attack on AES-256-GCM used this way is known**, and the best
known quantum attack still leaves about 128 bits. That is not a proof, and a mistake in our code could
still weaken it.

One thing follows from it: **everything rests on the vault key**. Whoever gets the recovery phrase can also
open old copies of the bucket, including files deleted after the copy was made.

## Nonces

Objects of a file use `HMAC(nonce key, identity ‖ SHA-256(exact plaintext))`, cut to 96 bits. The
same bytes give the same object, so a retry can never pair an old nonce with new content. Every file
has its own keys, which keeps the number of nonces per key at 65,536 or less.

Records and wrapped keys use random 96-bit nonces under vault-wide keys. That is safe far beyond
what one person's vault holds: 2^32 messages is the usual limit.

AES-GCM does not commit to its key. That matters where an attacker can choose keys or offer several
to try. Here every key comes from the vault key, and chunks are also fixed by their SHA-256 in the
encrypted manifest.

## Post-quantum evaluation

We make no post-quantum claim. This is what the evaluation found:

- The vault uses **no asymmetric key establishment**. Keys are random, derived or wrapped
  symmetrically, so there is no exchange that ML-KEM could replace. Adding one now would add code
  without protecting anything. It becomes relevant with sharing or device-to-device enrollment.
- Known quantum attacks halve the strength of symmetric keys at best. The 256-bit keys here keep a
  wide margin.
- The passkey signature (ES256) is not post-quantum. Nothing depends on it. Only the PRF output is
  used, and that is an HMAC.
- TLS, iCloud Keychain and the delivery of the app itself are outside our control. Recorded traffic
  holds what the bucket holds, and signatures made with the storage key, but not that key.

The suite number in every object header is what a later algorithm would change.

## Known gaps

- The recovery phrase cannot be replaced yet. If someone may have seen it, export everything and
  start a new vault.
- JavaScript cannot guarantee that memory is erased. Buffers we control are overwritten. Strings,
  engine copies and freed memory are not under our control. See the
  [threat model](threat-model.md#limits-of-a-web-app).
