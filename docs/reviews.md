# Security reviews

Reviews so far were done by separate AI reviewers that had not written the code and got no hints
about expected results. **They do not replace the professional review that the release checklist asks
for.** None found a way to the plaintext or the vault key without the factors.

## Server: accounts, sessions, storage (26 December 2026)

| Finding                                                                                                 | Result                                                                                            |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Races between publishing, deleting and abandoned uploads could miscount storage or leave objects behind | Fixed. Conditional transactions, and deleted files are checked for leftovers again after 24 hours |
| Parallel PIN attempts needed one atomic decision                                                        | Fixed. One transaction counts, compares and raises the session                                    |
| The setup code stayed valid after the vault existed                                                     | Fixed. `MAX_VAULTS` is 1                                                                          |
| Errors could be reported as conflicts that make the app give up                                         | Fixed                                                                                             |
| **Anyone can use up the free 100,000 requests a day**                                                   | **Open, needs a decision.** See [Deploying](deploying.md#before-you-store-anything-real)          |
| A late thumbnail of up to 256 KB can go uncounted                                                       | Accepted                                                                                          |

## Client: keys, locking, delivery (26 December 2026)

| Finding                                                                                                            | Severity  | Result                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------ |
| The PIN proof did not include the passkey. Server data and use of the device key together allowed offline guessing | Medium    | Fixed in the format, with new test vectors and a test                                      |
| A vault that finished opening while the app was hidden stayed open                                                 | Medium    | Fixed and tested                                                                           |
| An abandoned recovery left the vault key in the worker until the next lock                                         | Low       | Fixed and tested                                                                           |
| A refused recovery removed a working enrollment from the browser                                                   | Low       | Fixed and tested                                                                           |
| The server could present an unfinished import as published                                                         | Low       | Fixed and tested. Hiding records remains possible, see the [threat model](threat-model.md) |
| Names with direction marks could disguise an extension. An export honored partial requests                         | Low       | Fixed and tested                                                                           |
| Safari may show pictures of old history entries during a swipe                                                     | Suspected | Entries are now replaced on lock. **Needs a check on an iPhone**                           |

## Follow-up: the fixes themselves (26 December 2026)

A third reviewer read the code after the fixes above. Again no way to plaintext or keys, but nine
findings. All are fixed, each with a regression test unless noted.

| Finding | Severity |
| --- | --- |
| A new enrollment replaced the stored one before the server had accepted it. A lost connection at that moment could cost a working device its access | Medium |
| With the setup code and a vault's id, a setup begun before the vault existed could attach a stranger's device to it. That device could download ciphertext and **delete everything**, but not decrypt | Medium |
| If the answer to the last step of an import got lost, giving up that import deleted the finished file | Medium |
| Leaving the app in the quarter second while the vault opens froze the lock screen | Medium |
| Two exports of one film at once kept the vault open for 30 instead of 2 minutes (the double tap itself is not tested) | Medium |
| Pending enrollments could be finished by someone who reads the database. That allowed removing devices, not decryption | Low |
| Drafts of the format before the PIN proof changed would have burned attempts (not tested, no such vault exists) | Low |
| One import ending at the wrong moment made the whole library fail to load | Low |
| Some secrets were not overwritten after errors (not tested) | Low |

## Found with the debugger

`tests/e2e/forensics.spec.ts` stores photos named like agreements, contracts, medical and intimate
pictures, family photos and password lists. It then searches the JavaScript heap, the browser's
profile on disk and the complete server state for names, picture bytes, the PIN and the phrase. A
control confirms that the search finds them when they are there.

- **Fixed:** after a lock, React's previous render and the stack of an error object kept the item
  list with all names alive.
- **Remains:** the raw memory of the browser processes still held names and one copy of the recovery
  phrase after a lock. Pictures were not found. Script cannot erase that memory. Closing the app
  ends the process.
