# Security reviews

Reviews so far were done by separate AI reviewers that had not written the code and got no hints
about expected results. **They do not replace the professional review that the release checklist asks
for.** None found a way to the plaintext or the vault key without the factors.

The first reviews below are about an earlier version with a server of its own. That server is gone, and
with it the findings that concern only it. They stay here for the record.

## A vault on the device only, and backups (27 December 2026)

One reviewer, with the requirements but without our opinion of the code. No way to keys, names or contents, and no
request to a storage from such a vault. But thirteen findings, several about the only copy of a photo. All were fixed
before this version was published. The tests are in [`local.test.ts`](../packages/sdk/tests/local.test.ts) and
[`local.spec.ts`](../tests/e2e/local.spec.ts).

| Finding | Severity |
| --- | --- |
| Two windows could each create a vault. The later one overwrote what the recovery phrase of the earlier one needs, and its photos were lost for good | **Critical** |
| A backup file that was cut off passed the check if a good one had been checked before | High |
| After a backup of new items only, the app said that this file held everything | High |
| Two backups of the same day had the same file name, so saving the second could replace the first | High |
| Adding a bucket removed restored items without a word if the bucket had a proof of their deletion | High |
| Items damaged on the device counted as "in the vault already" and were not repaired by a restore | High |
| A restore did not notice a missing file of a backup, nor an end filled with zeros | Medium |
| Two windows that restored the same backup could remove each other's result | Medium |
| A window that did not know that another one had added a bucket deleted items only on the device, and called uploaded ones damaged | Medium |
| Recovering another vault from a bucket took the place of the vault on the device without a warning | Medium |
| A lock in the middle of a deletion, or a deletion in another window, looked like a loss | Medium |
| A vault opened from a backup never asked the browser to keep its data (not covered by a test) | Medium |
| Smaller ones: no way to repeat a restore after adding a bucket, an empty tile after deleting and restoring, a damaged copy taken instead of a good one | Low |

The same reviewer then checked the fixes. The thirteen were gone as described, but there were nine more findings and some smaller
ones. Those are fixed and tested as well:

| Finding | Severity |
| --- | --- |
| After adding a bucket, the copy on the device was deleted as soon as the bucket listed the item, even if it had lost a part of it | High |
| A deletion that failed was carried out later, although the user had kept the item | Medium |
| If another device had deleted an item in the bucket, adding that bucket deleted the original on this device without a word | Medium |
| An item whose record was damaged could not be restored | Medium |
| The check called a backup unreliable if its items had been deleted from the vault, although it was the last copy | Medium |
| A new vault could shut out uploads of an earlier one that had never finished | Low to medium |
| A deletion proof from a bucket could remove a restored item later | Low |
| A restore did not notice what a bucket had lost | Low |
| A restore could check what a viewer still held in memory instead of what it had written | Low |

Nobody has reviewed these last fixes again. The reviewer worked with the simulated storage and browser, not with a real iPhone.

Our own tests found another one, which also concerned vaults with a bucket: a file of the app that was missing for a moment was
answered with an error that the browser was told to keep for a year. That instruction is gone.

## Without a server (26 December 2026)

One reviewer, with the requirements but without our opinion of the code. No way to keys, names or the
PIN, but eleven defects. Two could lose the only copy of a finished item. All are fixed, each with a
regression test unless noted. Most are in [`races.test.ts`](../packages/sdk/tests/races.test.ts).

| Finding | Severity |
| --- | --- |
| Device A gives an import a new name because B cancelled it. If A lost its connection before the old name was gone, the next look at the library deleted the only copy | **Critical** |
| A cancellation that was taken back could hide from the publisher while parts were already being removed | **Critical** |
| A second window could discard an import that the first one had just finished | High |
| Deleting an item in a second window did not reach the storage if that window did not know about the upload | High |
| By hiding a record and replaying an old one, a dishonest storage could get the app to delete parts of a good item | High |
| One record that could not be read hid the whole library | Medium |
| On a connection below about 1 Mbit/s all uploads ran into the same time limit again and again | Medium |
| A cut-off list of objects was taken for complete | Low |
| Replacing the storage key could bring back an enrollment that was destroyed in the meantime | Low |
| A new storage key that may delete was not used for that until the next unlock | Low |
| The security policy allowed the provider's whole address, not only the bucket (not covered by a test) | Low |

While fixing these we found that two windows could overwrite each other's memory of the vault. That is
fixed and tested as well. The reviewer did not test real browsers or a real iPhone, and nobody has reviewed
the fixes again.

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

## Encrypt first, rollback check, own bucket (26 December 2026)

One reviewer, with the requirements but without our opinion of the code. No way to plaintext or keys,
but ten defects, one of them critical. All were fixed before this version was published.

| Finding | Severity |
| --- | --- |
| An import given up on one device and uploaded again from another was deleted from the bucket a day later, by the cleanup of the first attempt | **Critical** |
| Moving a vault to another bucket could lose uploads made during the move (procedure changed, not covered by a test) | Medium |
| If the memory of the device could not be read once, the next change replaced it with an empty one, and the rollback check was silently gone | Medium |
| Items deleted under the previous server version would show as damaged | Medium |
| A lock between publishing and tidying up left the encrypted copy on the device for good | Low |
| "Device full" could appear as an unknown error | Low |
| Uploads could wait behind a deleted one until the next unlock (not covered by a test) | Low |
| An import discarded in another window could come back without its content | Low |
| An import cancelled at the last moment was kept | Low |
| A failure during deployment could hide which bucket is in use (not covered by a test) | Low |

Our own tests found another one first: in WebKit, the database of a worker that was ended by a lock
can stay open. Removing the emptied outbox then waited forever, in 5 of 15 runs, and the upload seemed
stuck at 100%. The outbox is now removed only when no worker has been ended, or when the app is next
opened. After that change 16 of 16 runs passed.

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
