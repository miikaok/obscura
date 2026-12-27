# The .obs container, version 1 (draft)

Status: **draft**. Version 1 is frozen once the iPhone test and an outside review are done. Until
then a change may make existing vaults unreadable. Test vectors: [`vectors/obs-v1.json`](../vectors/obs-v1.json).

All integers are big-endian. `‖` joins bytes. Identifiers are 16 random bytes.

## Object

Every encrypted object is stored on its own and has this layout:

| Offset | Bytes  | Field                                                          |
| ------ | ------ | -------------------------------------------------------------- |
| 0      | 3      | `"OBS"`                                                        |
| 3      | 1      | Container version, `1`                                         |
| 4      | 1      | Kind                                                           |
| 5      | 1      | Suite: `1` is AES-256-GCM, HKDF-SHA-256, HMAC-SHA-256, SHA-256 |
| 6      | 2      | Reserved, `0`                                                  |
| 8      | 12     | Nonce                                                          |
| 20     | n + 16 | Ciphertext and tag                                             |

`prefix` below means the first 8 bytes. It is authenticated with every object, so an object cannot be
passed off as another kind, version or suite. Readers refuse unknown values. Suite numbers are
never reused.

| Kind | Content                     | Key (HKDF label)             | Associated data after `prefix`                                                          |
| ---- | --------------------------- | ---------------------------- | --------------------------------------------------------------------------------------- |
| 1    | Chunk                       | `obscura/v1/file/chunk`      | file ‖ version u32 ‖ original length u64 ‖ chunk size u32 ‖ chunk count u32 ‖ index u32 |
| 2    | Manifest                    | `obscura/v1/file/manifest`   | file ‖ version u32                                                                      |
| 3    | Thumbnail                   | `obscura/v1/file/thumbnail`  | file ‖ version u32                                                                      |
| 4    | Record                      | `obscura/v1/vault/record`    | vault ‖ record ‖ revision u32                                                           |
| 5    | Wrapped file key            | `obscura/v1/vault/file-wrap` | vault ‖ file ‖ version u32                                                              |
| 6    | Wrapped vault key, device   | `obscura/v1/device/wrap`     | vault ‖ enrollment                                                                      |
| 7    | Wrapped vault key, recovery | `obscura/v1/recovery/wrap`   | vault ‖ recovery id                                                                     |
| 8    | Memory of a device          | `obscura/v1/vault/memory`    | vault                                                                                   |
| 9    | Storage key of a device     | `obscura/v1/vault/storage`   | vault ‖ enrollment                                                                      |

HKDF-SHA-256 takes the parent key as input, the label as `info`, and as salt: file ‖ version for
kinds 1 to 3, the vault id for 4, 5, 8 and 9, the enrollment salt for 6, nothing for 7.

## Nonces

Kinds 1 to 3 use the first 12 bytes of

`HMAC-SHA-256(nonce key, "obscura/v1/nonce" ‖ prefix ‖ file ‖ version ‖ index u32 ‖ SHA-256(plaintext))`

where `plaintext` is exactly what AES-GCM receives, padding included, and `index` is 0 for manifest
and thumbnail. Kinds 4 to 9 use random nonces.

## Chunks

An original of 1 byte or more is cut into chunks of a power of two between 64 KiB and 16 MiB, by
default 4 MiB. Only the last may be short. A file has at most 65,536 chunks. An interrupted import
continues with the same keys and layout. New content always gets a new file id and key.

Each chunk is stored raw, or as raw DEFLATE (RFC 1951) if its type is one that compresses, such as
BMP or TIFF, and that saves at least 5%. The payload is then padded with zeros to a Padmé length
(at least 4 KiB, never more than the chunk size), which hides exact sizes at a cost below 12%.

## Manifest

`"OBSM" ‖ schema u16 = 1 ‖ file ‖ version u32 ‖ original length u64 ‖ chunk size u32 ‖ chunk count u32 ‖ digest algorithm u8 = 1 ‖ SHA-256 of the original`,
then for every chunk `codec u8 (0 raw, 1 deflate) ‖ payload length u32 ‖ SHA-256 of the encrypted object`.

That is 75 bytes and 37 per chunk. Readers refuse trailing bytes, impossible lengths and two equal
checksums.

## Record

`length u16 ‖ body ‖ zeros` up to a multiple of 512 bytes. The body is
`schema u16 = 1 ‖ item kind u8 (1 file, 2 folder) ‖ parent u8 (0, or 1 and an id) ‖ created u64 (ms) ‖ name`,
and for files also
`file ‖ version u32 ‖ original length u64 ‖ chunk size u32 ‖ media type ‖ width u32 ‖ height u32 ‖ duration u32 (ms) ‖ flags u8 (1: has thumbnail) ‖ wrapped file key`.
Names (at most 255 bytes of UTF-8), media types and the wrapped key carry a u16 length.

The revision says what a record states. Each is a separate object, and none is ever changed.

| Revision | Content | Meaning |
| --- | --- | --- |
| 0 | Record | Draft: an import in progress |
| 1 | Record | Published |
| 2 | Empty plaintext | Proof of deletion |
| 3 | Empty plaintext | Proof that an unfinished import was given up |

Because the revision is authenticated, a draft cannot be passed off as published. To judge an item, a
reader takes only revisions that open correctly and ignores the others: with 2 it is deleted, else with 1
it exists, else with 3 it was given up, else with 0 it is unfinished. A writer sends 1 only after all parts
are stored, and removes parts only after it has opened a 2, or a 3 while there is no 1. A 3 is never taken
back, and whoever publishes looks for one afterwards.

## Memory of a device

JSON, padded with spaces to a multiple of 4,096 bytes:
`{"live": [[record id, name, created ms], …], "deleted": [record id, …]}`. It never leaves the device.

## Reading

To show a range, map it to chunks, and for each: fetch, compare length and SHA-256 with the
manifest, decrypt, check padding and codec length, then release. **No byte is released before its
chunk is authenticated.** A full export also compares the SHA-256 of the original at the end.

## Storage names

| Name | Content |
| --- | --- |
| `vault` | vault id ‖ recovery id ‖ wrapped vault key (kind 7). Written once, never replaced |
| `VAULT/records/RECORD.REVISION` | Record (kind 4) |
| `VAULT/files/RECORD/00000` and so on | Chunks (kind 1) |
| `VAULT/files/RECORD/manifest`, `…/thumbnail` | Kinds 2 and 3 |
| `check/…` | 16 zero bytes, removed at once: tests a new storage key |

Ids are random and in base64url without padding. Kinds 6, 8 and 9 stay on the device. A vault on the device only
also keeps the content of `vault` there, so that the recovery phrase works without anything else.

## Backup files

A backup of a vault without a bucket is one or more `ustar` archives. Each starts with the object `vault` and an empty
object that says what the file is: `VAULT/backup/SET/TOTAL/1-of-3`. All files of one backup share the random `SET`.
`TOTAL` is how many items this backup and earlier ones hold together, so that a restore notices a file that is not there. Then come whole items: the parts, then the record with
revision 1. Names and contents are those of the table above, so an unpacked backup is a valid bucket. Times and owners
are zero. The file ends with exactly two empty blocks.

A reader refuses a file that does not start with `vault`, and files of different vaults together. It ignores other
names, and trusts nothing before it has opened the record, every chunk, the manifest and the thumbnail. An archive
that ends in any other way was cut off, also if zeros fill the rest. What came before is still good.

Nothing vouches for the label or for the number of items. **Someone who can change a backup file can take whole items
out of it unnoticed**, but cannot alter one or make one up. The check after saving finds this, because it compares the file with the
vault. A restore on a new device cannot.

## Why not an existing format

We looked for a format that Web Crypto can run, that opens any chunk on its own, that produces
identical bytes when an upload is retried, and that fixes the length and digest of the whole.

| Format                                                                                                      | Random access  | Fits Web Crypto        | Why it is not used directly                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------- | -------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Tink AES-GCM-HKDF streaming](https://developers.google.com/tink/streaming-aead/aes_gcm_hkdf_streaming)     | Yes            | Yes                    | **The closest one.** Salt and nonce prefix are random per stream and nonces count segments. Resuming with a changed source would reuse a nonce for new content, unless digests are kept elsewhere. No manifest |
| [age](https://github.com/C2SP/C2SP/blob/main/age.md)                                                        | Yes            | No, ChaCha20-Poly1305  | All encryption would move into WASM. One file with a counter nonce, 64 KiB chunks                                                                                                                              |
| [libsodium secretstream](https://doc.libsodium.org/secret-key_cryptography/secretstream)                    | No, sequential | No, XChaCha20-Poly1305 | Cannot seek in a film                                                                                                                                                                                          |
| [AWS Encryption SDK](https://docs.aws.amazon.com/encryption-sdk/latest/developer-guide/message-format.html) | Frames         | Yes                    | Built around its own key providers and one message per file. It offers key commitment, which version 2 should consider                                                                                         |

What we took from them: segment-bound nonces and the reasoning in
[Hoang, Reyhanitabar, Rogaway and Vizár (2015)](https://eprint.iacr.org/2015/189), HKDF per file from
Tink, strict parsing from age. The manifest and the content-derived nonce are the additions, and an
auditor should look at them first.
