# The PIN limit

The goal: after about ten wrong PINs in a row the data cannot be opened any more, and **not even
someone who controls the server, Cloudflare or a court order can turn the counter back**.

**Today's counter does not reach that goal.** It stops thieves and strangers. This page says what we
tried on 26 December 2026, what held, and what we recommend.

## Why software cannot do it

A counter is a number in a memory. Whoever can copy that memory and write it back later has all
attempts again. Mathematics does not help: a ratchet that burns a key after each attempt is undone
by a copy made before the attempt. So the counter must live in hardware that nobody can write back.

## What we tried

| Idea | Experiment | Result |
| --- | --- | --- |
| **1. The browser counts** and deletes its key | Ten wrong PINs in Chromium, then the browser's files put back from a copy | **Fails.** The key was gone, and the right PIN opened it again after the copy was put back |
| **2. The server counts** (today) | Database row put back after each wrong PIN | **Fails** against whoever controls the server. The vault still opened after 25 wrong PINs |
| | Unlocked phone storage, passkey and database together | **Fails.** The PIN can be tested without any server |
| **3. Several servers count**, each with a part, using a standard oblivious function ([RFC 9497](https://www.rfc-editor.org/rfc/rfc9497)) | Three holders, the attacker controls two, then three | **Holds while one of them is honest:** ten guesses, then nothing. With all three the PIN fell at once |
| **4. A security key counts** (FIDO2, such as a YubiKey) | Open-source key firmware in a simulator, unplugged after every guess | **Holds.** After 8 wrong PINs the right one was refused too, also after unplugging. A reset deletes the secret |
| | The same, with an old image of its memory written back | All 8 attempts return. So everything rests on the chip not letting anyone do that |
| | Obscura with a virtual USB key in Chromium | The vault opens with the key, and not when it refuses the PIN or was reset |
| **5. The iPhone counts** | Reading Apple's documentation only | Exactly the right hardware, but we found no way for an app to use it for its own PIN |
| **6. No counter, a longer secret** | Speed of our Argon2id settings on one desktop: about 64 guesses a second | Works without trusting anyone, see [below](#if-you-do-not-want-to-buy-anything) |

At that speed all six-digit PINs take under five hours on one desktop.

The tests for idea 2 are in [`pin-limit.test.ts`](../packages/sdk/tests/pin-limit.test.ts). The others
were prototypes and are not part of the app.

## Decision

**Use a security key as the counter, as an option next to the iPhone's passkey. It is not built yet.**

The vault key already depends on a secret that only the passkey can compute. If that passkey lives on a
security key, the key asks for its own PIN before computing anything and counts the attempts itself.
Then the phone, the server and the six-digit PIN together are not enough.

What that means in practice:

- **The limit is 8, not 10.** [The standard](https://fidoalliance.org/specs/fido-v2.1-ps-20210615/fido-client-to-authenticator-protocol-v2.1-ps-errata-20220621.html)
  allows no more than 8, and [YubiKeys use 8](https://docs.yubico.com/hardware/yubikey/yk-tech-manual/yk5-apps-pins.html).
  A correct PIN starts the count again.
- You type that PIN in the prompt of iOS, and hold the key to the phone at every unlock.
- Anyone who gets hold of the key can destroy its secret with 8 wrong PINs.
- Buy firmware 5.7 or later. Older YubiKeys have a flaw that
  [specialised equipment can exploit](https://www.yubico.com/support/security-advisories/ysa-2024-03/).
- Avoid the YubiKey Bio for now: WebKit has [an open bug](https://bugs.webkit.org/show_bug.cgi?id=314934)
  with it. According to a comment there, other YubiKeys work on iOS 26.5.

What it does **not** promise:

- **"Not even the NSA" cannot be proven.** Someone may be able to open the chip. The step is from
  "sign in and restore a backup" to "attack a secure chip in a laboratory", one key at a time.
- **The recovery phrase goes around every counter.** If the 24 words exist, the data can be opened. For
  "gone after 8 attempts" they must not exist, and then a lost or broken key also means that all is lost.
- **Changed app code goes around it too.** Whoever controls the hosting can wait for your next unlock.
  See [client delivery](threat-model.md#client-delivery).

Before building it, one thing has to be tested on a real iPhone: that Safari and the installed app get
the secret from the key over NFC or USB-C. Safari [supports it since 26.4](https://developer.apple.com/documentation/safari-release-notes/safari-26_4-release-notes).

Idea 3 is the second choice. It needs several operators who would not all give in to the same order,
which one person running a vault does not have. A native app would not solve this alone, because
Apple's counter is for the phone's passcode.

## If you do not want to buy anything

**Let the iPhone's own counter work for you.** Chips from autumn 2020 or later erase the secret behind the
phone's passcode [when the limit is exceeded](https://support.apple.com/guide/security/the-secure-enclave-sec59b0b31ff/web).
Turn on Settings > Face ID & Passcode > **Erase Data**, and use a long passcode with letters. This
protects a locked phone. It does not help if you are made to unlock it, and the passkey may also exist
in iCloud Keychain.

**Or use a longer secret than six digits.** Time to try everything, for an attacker who already has the
phone's storage, the passkey and the database:

| Secret | One desktop | A million desktops |
| --- | --- | --- |
| 6 digits (today) | Hours | Under a second |
| 10 random letters and digits | 1.8 million years | 2 years |
| 6 random words (from 7,776) | 10^14 years | 100 million years |

Obscura accepts only six digits today.
