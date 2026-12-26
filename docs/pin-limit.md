# The PIN limit

The goal: after about ten wrong PINs in a row the data cannot be opened any more, and **not even
someone with unlimited means can turn the counter back**.

**A web app cannot reach that goal with a six-digit PIN.** Your iPhone can come close, if you
[set it up](#what-to-do).

## What the limit does today

Obscura counts on the device. An attempt counts before the PIN is checked, so closing the app does not
make it free. After the 5th to 9th failure you wait 1, 5, 15, 60 and 240 minutes. The 10th deletes this
browser's keys, and only the recovery phrase helps. A correct PIN starts the count again.

| Who | Does the limit hold? |
| --- | --- |
| Someone with your unlocked phone | **Yes**, if all they do is use the app. The waits depend on the phone's clock, so setting it forward skips them, but not the limit of ten |
| Someone who copied the bucket | Not needed. A copy of the bucket contains nothing that a PIN protects |
| Someone who can read and write the browser's storage on the phone, **and** can use your passkey | **No.** They put the storage back after each attempt, or skip the app. All six-digit PINs take under five hours on one desktop |

The third one is a forensic laboratory with your unlocked phone or its passcode. Without the passkey they
have nothing to test a PIN against.

## Why software cannot do it

A counter is a number in a memory. Whoever can copy that memory and write it back later has all
attempts again. Mathematics does not help: a ratchet that burns a key after each attempt is undone
by a copy made before the attempt. So the counter must live in hardware that nobody can write back.

## What we tried

| Idea | Experiment, 26 December 2026 | Result |
| --- | --- | --- |
| **1. The browser counts** and deletes its key (today) | Ten wrong PINs in Chromium, then the browser's files put back from a copy | **Fails** against that. The right PIN opened it again |
| **2. A server counts** (earlier version) | Database row put back after each wrong PIN | **Fails** against whoever controls the server. The vault still opened after 25 wrong PINs |
| **3. Several servers count**, each with a part, using a standard oblivious function ([RFC 9497](https://www.rfc-editor.org/rfc/rfc9497)) | Three holders, the attacker controls two, then three | **Holds while one of them is honest.** With all three the PIN fell at once |
| **4. A security key counts** (FIDO2) | Open-source key firmware in a simulator, unplugged after every guess | **Holds.** After 8 wrong PINs the right one was refused too |
| **5. The iPhone counts** | Reading Apple's documentation only | Exactly the right hardware. An app cannot use it for its own PIN, but it guards the phone's passcode |
| **6. No counter, a longer secret** | Speed of our Argon2id settings on one desktop: about 64 guesses a second | Works without trusting anyone. Six random words would take 10^14 years |

The tests for idea 1 are in [`pin-limit.test.ts`](../packages/sdk/tests/pin-limit.test.ts). The others were
prototypes and are not part of the app.

## Decision

**The iPhone counts (5), and Obscura's own limit is a second line.** A security key was ruled out, a
passphrase of random words is too hard to remember, and several independent operators do not exist for
a vault of one person. A server of our own only moved the problem to whoever controls it, so it is
gone.

The vault cannot be opened without a 256-bit secret that the passkey computes. On an iPhone that takes
Face ID or the phone's passcode, and chips from autumn 2020 or later erase the secret behind the
passcode [when the limit is exceeded](https://support.apple.com/guide/security/the-secure-enclave-sec59b0b31ff/web).

## What to do

1. Settings > Face ID & Passcode > **Erase Data**. After ten wrong passcodes the phone erases itself.
2. Use a **long passcode with letters** for the phone. Face ID means that you rarely type it.
3. Protect your **Apple account**, because iCloud Keychain can carry the passkey to another device. That
   device still lacks this browser's keys.
4. Keep the 24 words on paper, away from the phone. They go around every counter.

## What this does not promise

- **"Not even the NSA" cannot be proven.** This rests on Apple's chip. We have not tested it, and someone
  may know a way in.
- **It protects a locked phone.** If you are made to unlock it, only Obscura's PIN and its weaker limit are
  left.
- **Changed app code goes around it.** Whoever controls the hosting can wait for your next unlock. See
  [client delivery](threat-model.md#client-delivery).
