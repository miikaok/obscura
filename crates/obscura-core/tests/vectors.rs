//! Keeps `vectors/obs-v1.json` in step with the implementation.
//!
//! The file is the contract with every other implementation. If this test
//! fails, the format changed: that needs a new version, not a new file. While
//! version 1 is still a draft, regenerate with `UPDATE_VECTORS=1 cargo test`.
#![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]
#![allow(clippy::cast_possible_truncation, clippy::arithmetic_side_effects)]

mod support;

use obscura_core::*;
use serde_json::{Value, json};
use support::{gcm_seal, hkdf32, hmac256, import, sample, sha256};

const PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../vectors/obs-v1.json");

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn build() -> Value {
    let vault_id: Id = [0x11; 16];
    let record_id: Id = [0x22; 16];
    let file_id: Id = [0x33; 16];
    let enrollment_id: Id = [0x44; 16];
    let vault_key = [0x55; 32];
    let file_key = [0x66; 32];
    let wrap_nonce = [0x77; 12];
    let record_nonce = [0x88; 12];

    let derive =
        |ikm: &[u8], salt: &[u8], label: KeyLabel| hkdf32(ikm, salt, label.as_str().as_bytes());
    let labels: serde_json::Map<_, _> = KeyLabel::ALL
        .iter()
        .map(|label| (format!("{label:?}"), Value::from(label.as_str())))
        .collect();

    // File: two chunks, the second short and padded.
    let original = sample(MIN_CHUNK_SIZE as usize + 5000, 0x99);
    let sealed = import(&original, file_id, &file_key, MIN_CHUNK_SIZE);
    let chunks: Vec<Value> = (0u32..)
        .zip(&sealed.objects)
        .map(|(index, object)| {
            let entry = sealed.manifest.entry(index).unwrap();
            json!({
                "index": index,
                "payload_len": entry.payload_len,
                "sealed_len": object.len(),
                "aad": hex(&sealed.context.chunk_aad(index).unwrap()),
                "header": hex(&object[..HEADER_LEN]),
                "sha256": hex(&entry.checksum),
            })
        })
        .collect();
    let manifest = sealed.manifest.encode();
    let sealed_manifest = sealed.keys.seal(&sealed.context, Kind::Manifest, 0, &manifest);
    let thumbnail = sample(64, 0xaa);
    let sealed_thumbnail = sealed.keys.seal(&sealed.context, Kind::Thumbnail, 0, &thumbnail);

    // Wrapped file key and record.
    let wrap_key = derive(&vault_key, &vault_id, KeyLabel::VaultFileWrap);
    let mut wrapped_key = Envelope::new(Kind::WrappedFileKey, wrap_nonce).header().to_vec();
    let wrap_aad = wrapped_file_key_aad(&vault_id, &file_id, 1);
    wrapped_key.extend(gcm_seal(&wrap_key, &wrap_nonce, &wrap_aad, &file_key));
    let record = ItemRecord {
        parent: Some([0xbb; 16]),
        name: "Kesäyö.mov".into(),
        created_ms: 1_766_750_400_000,
        file: Some(FileDetails {
            file_id,
            version: 1,
            original_len: original.len() as u64,
            chunk_size: MIN_CHUNK_SIZE,
            mime: "video/quicktime".into(),
            width: 1920,
            height: 1080,
            duration_ms: 24_000,
            has_thumbnail: true,
            wrapped_key: wrapped_key.clone(),
        }),
    };
    let record_plain = record.encode().unwrap();
    let record_key = derive(&vault_key, &vault_id, KeyLabel::VaultRecord);
    let mut record_object = Envelope::new(Kind::Record, record_nonce).header().to_vec();
    let aad = record_aad(&vault_id, &record_id, 1);
    record_object.extend(gcm_seal(&record_key, &record_nonce, &aad, &record_plain));

    // A deleted item: nothing, sealed as the revision after the last one. An
    // import that was given up is the same with revision 3.
    let mut deleted = Envelope::new(Kind::Record, wrap_nonce).header().to_vec();
    let aad = record_aad(&vault_id, &record_id, 2);
    deleted.extend(gcm_seal(&record_key, &wrap_nonce, &aad, &[]));

    // What a device remembers. Its content is private to the client.
    let memory_key = derive(&vault_key, &vault_id, KeyLabel::VaultMemory);
    let mut memory = Envelope::new(Kind::DeviceMemory, wrap_nonce).header().to_vec();
    memory.extend(gcm_seal(&memory_key, &wrap_nonce, &device_memory_aad(&vault_id), b"{}"));

    // The storage credentials of one device. Their encoding is private to the client.
    let access_key = derive(&vault_key, &vault_id, KeyLabel::VaultStorage);
    let mut access = Envelope::new(Kind::StorageAccess, wrap_nonce).header().to_vec();
    let aad = storage_access_aad(&vault_id, &enrollment_id);
    access.extend(gcm_seal(&access_key, &wrap_nonce, &aad, b"{}"));

    // Unlock: PIN, browser-held device key and passkey PRF output.
    let (salt, device_key, prf_output) = ([0xc1; 32], [0xc2; 32], [0xc3; 32]);
    let params = KdfParams { memory_kib: 19 * 1024, passes: 2, lanes: 1 };
    let pin_key = derive_pin_key(b"493817", &salt, params).unwrap();
    let mut binding = KeyLabel::PinBinding.as_str().as_bytes().to_vec();
    binding.extend_from_slice(&enrollment_id);
    binding.extend_from_slice(pin_key.as_slice());
    let bound_pin = hmac256(&device_key, &binding);
    let device_ikm = [bound_pin, prf_output].concat();
    let device_wrap_key = derive(&device_ikm, &salt, KeyLabel::DeviceWrap);
    let device_aad = vault_key_aad(Kind::WrappedVaultKeyDevice, &vault_id, &enrollment_id).unwrap();
    let mut wrapped_device =
        Envelope::new(Kind::WrappedVaultKeyDevice, wrap_nonce).header().to_vec();
    wrapped_device.extend(gcm_seal(&device_wrap_key, &wrap_nonce, &device_aad, &vault_key));

    // Recovery.
    let recovery_secret = [0xd1; 32];
    let recovery_id = &derive(&recovery_secret, &[], KeyLabel::RecoveryId)[..16];
    let recovery_wrap_key = derive(&recovery_secret, &[], KeyLabel::RecoveryWrap);
    let recovery_aad = vault_key_aad(
        Kind::WrappedVaultKeyRecovery,
        &vault_id,
        &Id::try_from(recovery_id).unwrap(),
    )
    .unwrap();
    let mut wrapped_recovery =
        Envelope::new(Kind::WrappedVaultKeyRecovery, wrap_nonce).header().to_vec();
    wrapped_recovery.extend(gcm_seal(&recovery_wrap_key, &wrap_nonce, &recovery_aad, &vault_key));

    let padding: Vec<Value> = [1, 4096, 4097, 100_000, 3_000_000, 4_194_303, 4_194_304]
        .iter()
        .map(|len| json!([len, padded_len(*len, DEFAULT_CHUNK_SIZE)]))
        .collect();
    let plan = ChunkPlan::new(10_000_000, DEFAULT_CHUNK_SIZE).unwrap();
    let ranges: Vec<Value> =
        [(0, 2), (4_194_300, 4_194_310), (9_999_999, 10_000_000), (0, 10_000_000)]
            .iter()
            .map(|(start, end)| {
                let slices: Vec<_> = plan
                    .map_range(*start, *end)
                    .unwrap()
                    .map(|slice| json!([slice.index, slice.skip, slice.take]))
                    .collect();
                json!({ "start": start, "end": end, "slices": slices })
            })
            .collect();

    json!({
        "format": "OBS",
        "version": FORMAT_VERSION,
        "status": "draft",
        "note": "sample(len, seed): SHA-256 chain. block0 = SHA-256(seed byte), block(n+1) = SHA-256(block n), concatenated and truncated to len.",
        "labels": labels,
        "vault": {
            "vault_id": hex(&vault_id), "vault_key": hex(&vault_key),
            "record_key": hex(&record_key), "file_wrap_key": hex(&wrap_key),
            "memory_key": hex(&memory_key), "storage_key": hex(&access_key),
        },
        "file": {
            "file_id": hex(&file_id), "version": 1, "file_key": hex(&file_key),
            "original_len": original.len(), "original_seed": 0x99, "chunk_size": MIN_CHUNK_SIZE,
            "original_sha256": hex(&sha256(&original)),
            "key_salt": hex(&sealed.context.key_salt()),
            "chunk_key": hex(&sealed.keys.chunk), "manifest_key": hex(&sealed.keys.manifest),
            "thumbnail_key": hex(&sealed.keys.thumbnail), "nonce_key": hex(&sealed.keys.nonce),
            "chunks": chunks,
            "manifest": hex(&manifest), "sealed_manifest": hex(&sealed_manifest),
            "thumbnail": hex(&thumbnail), "sealed_thumbnail": hex(&sealed_thumbnail),
            "wrap_nonce": hex(&wrap_nonce), "wrapped_file_key": hex(&wrapped_key),
        },
        "record": {
            "record_id": hex(&record_id), "revision": 1, "nonce": hex(&record_nonce),
            "plaintext": hex(&record_plain), "sealed": hex(&record_object),
            "name": record.name, "parent": hex(&[0xbb; 16]), "created_ms": record.created_ms,
            "deleted_revision": 2, "sealed_deletion": hex(&deleted),
        },
        "memory": { "nonce": hex(&wrap_nonce), "plaintext": hex(b"{}"), "sealed": hex(&memory) },
        "storage_access": { "nonce": hex(&wrap_nonce), "plaintext": hex(b"{}"), "sealed": hex(&access) },
        "unlock": {
            "enrollment_id": hex(&enrollment_id), "pin": "493817", "salt": hex(&salt),
            "argon2id": { "memory_kib": params.memory_kib, "passes": params.passes, "lanes": params.lanes },
            "pin_key": hex(pin_key.as_slice()), "device_key": hex(&device_key),
            "bound_pin": hex(&bound_pin), "prf_output": hex(&prf_output),
            "wrap_key": hex(&device_wrap_key), "nonce": hex(&wrap_nonce),
            "wrapped_vault_key": hex(&wrapped_device),
        },
        "recovery": {
            "secret": hex(&recovery_secret), "id": hex(recovery_id),
            "wrap_key": hex(&recovery_wrap_key), "nonce": hex(&wrap_nonce),
            "wrapped_vault_key": hex(&wrapped_recovery),
        },
        "padding": { "chunk_size": DEFAULT_CHUNK_SIZE, "cases": padding },
        "ranges": { "original_len": 10_000_000, "chunk_size": DEFAULT_CHUNK_SIZE, "cases": ranges },
    })
}

#[test]
fn published_vectors_match() {
    let vectors = build();
    if std::env::var_os("UPDATE_VECTORS").is_some() {
        let text = serde_json::to_string_pretty(&vectors).unwrap();
        std::fs::write(PATH, text + "\n").unwrap();
    }
    let published: Value = serde_json::from_str(&std::fs::read_to_string(PATH).unwrap()).unwrap();
    assert_eq!(published, vectors, "the format no longer matches vectors/obs-v1.json");
}
