# Threat model and limitations

Obscura is meant for agreements, contracts, private and intimate pictures, family photos and
pictures of passwords. For every kind the damage is the same: someone else sees it, or it is lost.
The vault treats all of it alike and never looks at the content.

"Government-grade" is an ambition here, not a claim. Nobody outside this project has verified it.

## What is protected against whom

| Attacker | Result |
| --- | --- |
| Someone who copies the database and the bucket | Sees ciphertext, sizes and times. Cannot open the vault or test PINs |
| Cloudflare, or someone with your Cloudflare account, reading | The same, and your IP address and usage times |
| The same, changing data | Altered content is detected. Hiding, deleting or restoring old records is **not**, see below |
| The same, **changing the app itself** | **Can steal everything at the next unlock.** See [client delivery](#client-delivery) |
| Someone with your unlocked phone | Needs your PIN and Face ID or passcode once the vault has locked |
| Someone who knows your phone passcode | Can use the passkey, but still needs the PIN: ten attempts, with growing waits |
| Someone who takes over your Apple account | May get the synced passkey. Lacks the PIN and this browser's device key |
| Someone who finds the recovery phrase | **Opens the vault**, if they know its address |
| Malware with full access to the phone | Not protected |
| A malicious website | Cannot reach the vault. Requests from other sites are refused and nothing can be framed |
| Someone on the network | Sees that you use this address. TLS protects the rest, and the content is encrypted beneath it |

## What stays visible to the provider

Number of files, approximate sizes, upload and viewing times, which file is opened (as a random id),
IP addresses, and when you unlock. The app writes no request logs. Cloudflare keeps its own.

## Client delivery

This is the largest remaining risk, and it comes with every web app that encrypts in the browser.
Whoever controls the deployment decides which code runs next time. That is you, Cloudflare, and
anyone who gets your Cloudflare token or can merge to `main`.

What reduces it: no third-party code at run time, a strict Content Security Policy with Trusted
Types, pinned dependencies installed without scripts, a reproducible build, a required approval
before deployment, and `scripts/verify-deployment.mjs`, which compares every served file with your
own build. None of this protects a visitor who is served something else on purpose.

## Limits of a web app

| Limitation | Consequence | Native app |
| --- | --- | --- |
| Memory cannot be erased reliably | After a lock, names and one copy of a just-used recovery phrase were still found in freed browser memory. Pictures were not. Swiping the app away ends the process | Fixed buffers, wiped after use |
| The device key is guarded by the browser, not by hardware | Software with full device access could use it | Secure Enclave, unusable without Face ID or passcode |
| The code comes from the server on each update | See above | Signed and reviewed releases |
| iOS decides when to take the app switcher picture | The cover goes up on the first event that announces leaving. **Must be checked on your iPhone** | A documented moment before the picture is taken |
| No uploads in the background | A large import needs the app open. It resumes later | Background transfers |
| Third-party keyboards and screenshots | The PIN uses its own keypad. The recovery phrase uses the system keyboard. Screenshots cannot be blocked | The system keyboard can be enforced |
| Safari can evict storage of sites that are not on the Home Screen | You may need the recovery phrase | Keychain |
| The photo picker may convert | iOS can hand over JPEG instead of HEIC, or a re-encoded film. Obscura keeps exactly what it receives, which is not always the camera original | Direct access to originals |

## Known gaps in version 1

- **Omission and rollback.** The server can hide a file, or present a deleted one or an older state,
  without the app noticing. A signed list of all records would close this. It belongs in version 2.
- **No replacement for the recovery phrase.** If it leaks, export and start over.
- **Deleted data.** D1 keeps a 7-day history, so encrypted records can be restored for a week. R2
  objects are gone at once. Deleting does not reach copies someone made earlier.
- **Using up the free tier.** Anyone can send 100,000 requests and make the vault unreachable until
  midnight UTC. Nothing leaks. The remedy is in [Deploying](deploying.md#before-you-store-anything-real).
- **Exports are not encrypted.** They land in Photos or Files, may sync to iCloud, and are outside
  the vault's control.

## When to go native

The brief asks for a native client instead of a weaker model where the web cannot deliver. Our
recommendation: **use the web app for the first milestone, and build a native iOS client before
storing material whose exposure would do serious harm.** Client delivery, hardware-backed keys and
memory erasure cannot be solved in a web app.

The container and the server were designed for this. A Swift client can use the Rust core for the
format, CryptoKit for AES-GCM, a Secure Enclave key in place of the device key, and the same API. The
vault itself does not need to be encrypted again.
