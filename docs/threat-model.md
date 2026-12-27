# Threat model and limitations

Obscura is meant for agreements, contracts, private and intimate pictures, family photos and
pictures of passwords. For every kind the damage is the same: someone else sees it, or it is lost.
The vault treats all of it alike and never looks at the content.

"Government-grade" is an ambition here, not a claim. Nobody outside this project has verified it.

## What is protected against whom

| Attacker | Result |
| --- | --- |
| Someone who copies the whole bucket, or runs the storage | Sees ciphertext, sizes and times. Has nothing to guess: every key is random or needs the recovery phrase |
| The same, changing data | Altered content is detected. So is hiding files or bringing deleted ones back, on a device that has seen them, see [below](#omission-and-rollback) |
| Someone who finds a backup file | The same as someone who copies the bucket |
| Someone with a storage key | The same, and can **delete everything**. Keep a [second copy](deploying.md#a-second-copy) |
| Whoever controls the hosting, **changing the app itself** | **Can steal everything at the next unlock.** See [client delivery](#client-delivery) |
| Someone with your unlocked phone | Needs your PIN and Face ID or passcode once the vault has locked |
| Someone who knows your phone passcode | Can use the passkey, but still needs the PIN: ten attempts, with waits |
| A forensic laboratory with your **unlocked** phone or its passcode | **Should be expected to find the PIN and open the vault**, see [the PIN limit](pin-limit.md) |
| The same with your **locked** phone | Has to get past the iPhone itself first. [Set it up for that](pin-limit.md#what-to-do) |
| Someone who takes over your Apple account | May get the synced passkey. Lacks the PIN and this browser's device key |
| Someone who finds the recovery phrase | **Opens the vault**, if they can also read the bucket, a backup file or the storage of your browser |
| Malware with full access to the phone | Not protected |
| A malicious website | Cannot reach the vault. The bucket accepts browser requests from the app only, and nothing can be framed |
| Someone on the network | Sees that you use this address and this storage provider. TLS protects the rest, and the content is encrypted beneath it |

## What stays visible

**To the storage provider:** number of files, approximate sizes, upload and viewing times, which file is
opened (as a random name), which storage key was used, and **your IP address**. **To the host of the
app:** your IP address and when you load it. Most providers keep logs of their own.

## What waits on the device

In a [vault on the device only](on-this-device.md), everything below holds for the whole vault, for good.

Imports that are not uploaded yet stay in the browser's storage, encrypted, also while the vault is
locked. So do the sealed records of the library and the storage key. Someone who copies that storage
learns the bucket's address, how many items there are and the approximate sizes of what is waiting. If the
browser data is deleted before an upload ends, those items are gone. Keep the originals until then.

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
| No uploads in the background | An upload needs the app open and unlocked. It goes on at the next unlock | Background transfers |
| The PIN limit is a number in the browser's storage | Whoever can write that storage can reset it. See [the PIN limit](pin-limit.md) | The Secure Enclave can tie a key to Face ID or the passcode |
| Third-party keyboards and screenshots | The PIN uses its own keypad. The recovery phrase uses the system keyboard. Screenshots cannot be blocked | The system keyboard can be enforced |
| The browser can delete what a web app stores | You may need the recovery phrase. A vault on the device only **is lost** without a backup | Files that the system never clears, and that iPhone backups include |
| The photo picker may convert | iOS can hand over JPEG instead of HEIC, or a re-encoded film. Obscura keeps exactly what it receives, which is not always the camera original | Direct access to originals |

## Omission and rollback

Each device remembers, encrypted, which files it has seen and which were deleted. The app warns when
the storage leaves one out or lists a deleted one again. What it cannot notice:

- anything on a device that has just been recovered and remembers nothing yet
- a file that another device added and this one has never seen
- changes that you confirm with "Accept what the storage has"
- in a second open window, what only the first one has seen, until the second one saves something

A warning says that something is wrong. It does not bring a file back.

## Known gaps in version 1

- **No replacement for the recovery phrase.** If it leaks, export and start over.
- **Deleted data.** Objects are gone at once, unless the bucket keeps old versions or the storage key cannot
  delete. Copies someone made earlier stay, and the vault key still opens them.
- **Locking out a phone happens at the provider**, by deleting its storage key. Obscura cannot do it.
- **Only the app enforces the size limit.** Someone with a storage key can fill the bucket at your cost.
- **Exports are not encrypted.** They land in Photos or Files, may sync to iCloud, and are outside
  the vault's control. Backup files are encrypted.

## When to go native

The brief asks for a native client instead of a weaker model where the web cannot deliver. Our
recommendation: **use the web app for the first milestone, and build a native iOS client before
storing material whose exposure would do serious harm.** Client delivery, hardware-backed keys and
memory erasure cannot be solved in a web app.

The container and the storage layout were designed for this. A Swift client can use the Rust core for the
format, CryptoKit for AES-GCM, a Secure Enclave key in place of the device key, and the same bucket. The
vault itself does not need to be encrypted again.
