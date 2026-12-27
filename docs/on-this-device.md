# A vault on this device only

When you create a vault, you choose where it is kept: **in a storage bucket**, or **only on this
device**. In a vault on this device nothing is uploaded. The app does not ask for a storage key and
sends no request except for its own public files. Encryption, PIN, passkey and recovery phrase are the
same in both.

**The device holds the only copy**, so the backups are up to you.

## What can delete it

| Event | What is left |
| --- | --- |
| The phone is lost, broken or erased, also by "Erase Data" after ten wrong passcodes | Your backup files |
| Website data is cleared, or iOS clears it because space runs out | Your backup files |
| Obscura is removed from the Home Screen | Assume that only your backup files are left. We found no statement from Apple |
| A new iPhone is set up from an iCloud or computer backup | Assume the same |
| Ten wrong PINs in the app | Everything. The 24 words open it again on this device |
| The 24 words are lost, but the PIN still works | Export everything, then start a new vault |

The app asks the browser to [keep its data](https://webkit.org/blog/14403/updates-to-storage-policy/) when
space runs out. WebKit usually agrees for apps on the Home Screen, but promises nothing. Settings says so if it
has not agreed. Safari itself deletes what websites store
[after seven days without use](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/), so on an
iPhone this kind of vault exists only in the Home Screen app.

**If you cannot make backups regularly, use a bucket.**

## Backups

1. **Back up**, from the library or from Settings. Obscura first reads everything and leaves out what is damaged,
   by name.
2. **Save the file.** Up to 300 MB it goes through the share sheet, for example to Files, a drive or AirDrop.
   Larger ones go to your downloads, in parts of about 2 GB. An item is never split.
3. **Choose the saved file again.** A web app is never told whether a file was saved. So Obscura compares it with
   the vault byte for byte, and only then counts the items as backed up.

Later you can back up only what is new. **Keep the earlier files then: a restore needs all of them.** The file names
carry the date and time, and `new-items` if the file holds only those.

You can check an old file at any time. The app says if it is damaged, ends too early, or holds only a part of the vault.

A backup file is a normal `tar` archive with the same encrypted objects that a bucket would hold, see the
[format](format.md#backup-files). Whoever has it sees what a storage provider would see: how many items, their
approximate sizes, how many the vault had, and the date and time in the file name. **It opens only with the recovery phrase**, not with the PIN. Keep the two apart.
Someone who has both opens the vault.

## Restore

On a new device: *I have a recovery phrase*, *In a backup file*, then the 24 words and a new PIN and passkey. In an
open vault: Settings, *Restore a backup*.

Each item is decrypted once from the copy that stays on the device before it counts as restored. Damaged ones are
reported and leave nothing behind. If an item in the vault is damaged on this device, the restore repairs it from the
backup. The app also says if a backup file is missing. Items you deleted on this device stay deleted unless you ask for them. On a new
device nobody knows about those deletions, so they come back.

## Adding a bucket later

Settings, *Add a storage bucket*. The encrypted copies are uploaded as they are, so no original is needed. Each leaves
the device once the bucket has every part of it. If another device with the same vault has deleted an item in the bucket,
**your copy still counts and comes back there**: it may be the last one. The way back is to export the originals and import them into a new vault.

## Other limits

- **Deleting makes room for later imports, not for other apps.** WebKit keeps the space in its database until the
  vault is empty.
- **Originals stay in Photos**, and in iCloud if you sync it, until you delete them there.
- **The app still comes from the web.** Whoever controls the hosting can change it, also for this kind of vault. See
  the [threat model](threat-model.md#client-delivery).
- **One vault per device.** Another one can only be created after this one was deleted.
