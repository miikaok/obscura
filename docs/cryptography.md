# Keys and cryptography

No algorithm here is our own. Web Crypto provides AES-256-GCM, HKDF-SHA-256, HMAC-SHA-256 and
SHA-256. The RustCrypto `argon2` crate provides Argon2id (64 MiB, 3 passes, 1 lane), checked against
the reference implementation. How they are combined is ours, and that is what needs an audit.

## Key hierarchy

```
recovery phrase (24 words, 256 bits) ──HKDF──► recovery wrap key ──┐
                                                                   ├─► vault key (random, 256 bits)
PIN ─Argon2id─► + device key ─HMAC─► bound PIN ─┐                  │     ├─HKDF─► record key, memory key
passkey PRF output ─────────────────────────────┼─HKDF─► device ───┘     └─HKDF─► file wrap key
server share ───────────────────────────────────┘        wrap key                    │
                                                                      file key (random, one per file)
                                                                        └─HKDF─► chunk, manifest,
                                                                                 thumbnail, nonce keys
```

| Secret             | Where it is                                                 | Who can use it                                          |
| ------------------ | ----------------------------------------------------------- | ------------------------------------------------------- |
| PIN                | Memory only while typed and stretched                       | You                                                     |
| Device key         | This browser's IndexedDB, not extractable by script         | Code of this origin, on this device                     |
| Passkey PRF output | Evaluated by the system after Face ID, Touch ID or passcode | Any device your passkey syncs to                        |
| Server share       | D1                                                          | The server, which releases it after a correct PIN proof |
| Wrapped vault key  | IndexedDB (device copy), D1 (recovery copy)                 | Whoever has all factors, or the phrase                  |
| Recovery phrase    | On paper                                                    | Whoever holds it. It opens the vault alone              |

**The passkey is not device-bound.** iCloud Keychain syncs it. The device key is what ties an
enrollment to one browser, and it is protected by the browser, not by hardware.

## Unlocking

1. The server sends a single-use challenge. The passkey signs it and evaluates its PRF.
2. The server verifies the signature and opens a _stage 1_ session. It can submit PIN proofs and
   read how much storage is used, nothing else.
3. The worker computes `bound PIN = HMAC(device key, label ‖ enrollment ‖ Argon2id(PIN))` and
   `proof = HKDF(bound PIN ‖ PRF output)`.
4. The server compares SHA-256 of the proof. If it matches, it releases its share and raises the
   session to _stage 2_, which can read and write ciphertext.
5. The worker derives the device wrap key from bound PIN, PRF output and share, and unwraps the
   vault key into a key object that script cannot export.

A wrong PIN counts before the answer is sent, also with parallel requests. After the 5th to 9th
failure you wait 1, 5, 15, 60 and 240 minutes. The 10th deletes the share, and only the recovery
phrase helps. **Whoever controls the database can undo both**: D1 can be
[restored](https://developers.cloudflare.com/d1/reference/time-travel/) to any moment of the last 7
days, 30 on a paid plan. See [the PIN limit](pin-limit.md). After the next correct PIN the app tells
you how many wrong ones came before.

## What an attacker can do with copies

| They have                                        | Can they test PINs offline?                   | Can they open the vault?                 |
| ------------------------------------------------ | --------------------------------------------- | ---------------------------------------- |
| **Bucket alone**                                 | No, nothing in it depends on a PIN            | No                                       |
| Database and bucket                              | No, the device key and PRF output are missing | No                                       |
| Browser storage, and use of the device key       | No, there is nothing to compare with          | No                                       |
| Both of the above                                | No, the proof also depends on the passkey     | No                                       |
| Both, and the passkey                            | **Yes.** Six digits last hours at most        | Yes                                      |
| Passkey and live server                          | No. Ten guesses online, then no more          | Only with this browser's storage as well |
| Recovery phrase and live server, or its database | Not needed                                    | **Yes**                                  |

The fourth row was a review finding: until 26 December 2026 the proof did not include the passkey.

## Why the bucket can be anywhere

The bucket holds chunks, manifests and thumbnails, and nothing else. Their keys are derived from a
random 256-bit key per file. That key is stored only wrapped by the vault key, and only in the
database. So whoever has the whole bucket has no password to guess, no public key to break and no
wrapped key to attack. What remains is guessing 256 random bits, one file at a time. **No practical
attack on AES-256-GCM used this way is known**, and the best known quantum attack still leaves about
128 bits. That is not a proof, and a mistake in our code could still weaken it.

Deleting a file destroys its wrapped key. Copies of its objects that someone kept are then out of
reach even for the owner, once D1's 7-day history has passed.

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
- The passkey signature (ES256) is not post-quantum. Forging it would open a stage 1 session, which
  allows ten PIN attempts and yields no key.
- TLS, iCloud Keychain and the delivery of the app itself are outside our control. Recorded traffic
  holds ciphertext, the PIN proof and the server share, which do not open the vault without the
  device key and the PRF output. Recorded recovery traffic holds the wrapped vault key, but not the
  phrase.

The suite number in every object header is what a later algorithm would change.

## Known gaps

- The recovery phrase cannot be replaced yet. If someone may have seen it, export everything and
  start a new vault.
- JavaScript cannot guarantee that memory is erased. Buffers we control are overwritten. Strings,
  engine copies and freed memory are not under our control. See the
  [threat model](threat-model.md#limits-of-a-web-app).
