//! Behavioural tests of the vault format, including hostile inputs.
#![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::arithmetic_side_effects)]
#![allow(clippy::cast_possible_truncation, clippy::panic)]

mod support;

use obscura_core::*;
use proptest::prelude::*;
use support::{import, sample, sha256};

const SIZE: u32 = MIN_CHUNK_SIZE;
const KEY: [u8; 32] = [7; 32];

/// Fetches, checks and decrypts every chunk like an exporting client.
fn export(sealed: &support::Sealed, objects: &[Vec<u8>]) -> Result<Vec<u8>> {
    let mut verifier = ExportVerifier::new(&sealed.manifest);
    let mut out = Vec::new();
    for (index, object) in (0u32..).zip(objects) {
        sealed.manifest.verify_sealed(index, object.len(), &sha256(object))?;
        let mut frame = sealed
            .keys
            .open_chunk(&sealed.context, index, object)
            .ok_or(Error::ChecksumMismatch)?;
        frame.truncate(sealed.manifest.entry(index)?.payload_len as usize);
        verifier.absorb(index, &frame)?;
        out.extend(frame);
    }
    verifier.finish()?;
    Ok(out)
}

#[test]
fn round_trip_is_byte_identical() {
    for len in [1, 4095, 65_535, 65_536, 65_537, 200_000, 3 * 65_536] {
        let data = sample(len, 1);
        let sealed = import(&data, [1; 16], &KEY, SIZE);
        assert_eq!(export(&sealed, &sealed.objects).unwrap(), data, "length {len}");
    }
}

#[test]
fn rejects_missing_duplicated_reordered_and_cross_file_chunks() {
    let sealed = import(&sample(4 * 65_536, 2), [1; 16], &KEY, SIZE);
    let other = import(&sample(4 * 65_536, 2), [2; 16], &KEY, SIZE);

    let missing = &sealed.objects[..3];
    assert_eq!(export(&sealed, missing), Err(Error::MissingChunk));

    let mut duplicated = sealed.objects.clone();
    duplicated[2] = duplicated[1].clone();
    assert_eq!(export(&sealed, &duplicated), Err(Error::ChecksumMismatch));

    let mut reordered = sealed.objects.clone();
    reordered.swap(1, 2);
    assert_eq!(export(&sealed, &reordered), Err(Error::ChecksumMismatch));

    let mut crossed = sealed.objects.clone();
    crossed[1] = other.objects[1].clone();
    assert_eq!(export(&sealed, &crossed), Err(Error::ChecksumMismatch));

    let mut extra = sealed.objects.clone();
    extra.push(sealed.objects[0].clone());
    assert_eq!(export(&sealed, &extra), Err(Error::OutOfRange));
}

#[test]
fn authentication_alone_rejects_moved_chunks() {
    // Even if checksums were ignored, AES-GCM must refuse a chunk that is
    // offered at another position, in another file or with another length.
    let sealed = import(&sample(4 * 65_536, 3), [1; 16], &KEY, SIZE);
    let open = |ctx: &FileContext, index| sealed.keys.open_chunk(ctx, index, &sealed.objects[1]);
    assert!(open(&sealed.context, 1).is_some());
    assert!(open(&sealed.context, 2).is_none());

    let mut other_file = sealed.context;
    other_file.file_id = [9; 16];
    assert!(open(&other_file, 1).is_none());

    let mut other_version = sealed.context;
    other_version.version = 2;
    assert!(open(&other_version, 1).is_none());

    let mut truncated = sealed.context;
    truncated.plan = ChunkPlan::new(3 * 65_536, SIZE).unwrap();
    assert!(open(&truncated, 1).is_none());
}

#[test]
fn every_flipped_bit_in_a_chunk_is_detected() {
    let sealed = import(&sample(5000, 4), [1; 16], &KEY, SIZE);
    let original = &sealed.objects[0];
    for position in (0..original.len()).step_by(97).chain([0, 3, 4, 5, 6, 8, 19, 20]) {
        let mut object = original.clone();
        object[position] ^= 1;
        assert!(
            sealed.keys.open_chunk(&sealed.context, 0, &object).is_none(),
            "byte {position} is not authenticated"
        );
        assert!(export(&sealed, &[object]).is_err());
    }
}

#[test]
fn retry_reproduces_ciphertext_and_changed_content_changes_the_nonce() {
    let data = sample(2 * 65_536, 5);
    let first = import(&data, [1; 16], &KEY, SIZE);
    let retry = import(&data, [1; 16], &KEY, SIZE);
    assert_eq!(first.objects, retry.objects);

    let mut changed = data;
    changed[0] ^= 1;
    let changed = import(&changed, [1; 16], &KEY, SIZE);
    let nonce = |object: &[u8]| object[8..20].to_vec();
    assert_ne!(nonce(&first.objects[0]), nonce(&changed.objects[0]));
    assert_eq!(first.objects[1], changed.objects[1]);
}

#[test]
fn nonces_are_unique_for_identical_chunks_of_one_file() {
    let sealed = import(&vec![0; 8 * 65_536], [1; 16], &KEY, SIZE);
    let mut nonces: Vec<_> = sealed.objects.iter().map(|object| object[8..20].to_vec()).collect();
    nonces.sort();
    nonces.dedup();
    assert_eq!(nonces.len(), 8);
}

#[test]
fn importer_enforces_order_and_completeness() {
    let plan = ChunkPlan::new(3 * 65_536, SIZE).unwrap();
    let context = FileContext::new([1; 16], 1, plan).unwrap();
    let chunk = vec![0; 65_536];
    let entry = |n: u8| ChunkEntry { codec: Codec::Raw, payload_len: 65_536, checksum: [n; 32] };

    let mut importer = Importer::new(context).unwrap();
    assert_eq!(importer.absorb(1, &chunk), Err(Error::OutOfOrder));
    importer.absorb(0, &chunk).unwrap();
    assert_eq!(importer.absorb(0, &chunk), Err(Error::DuplicateChunk));
    assert_eq!(importer.absorb(1, &chunk[1..]), Err(Error::LengthMismatch));
    importer.absorb(1, &chunk).unwrap();
    importer.absorb(2, &chunk).unwrap();
    assert_eq!(importer.absorb(3, &chunk), Err(Error::OutOfRange));

    importer.record_sealed(2, entry(2)).unwrap();
    importer.record_sealed(0, entry(0)).unwrap();
    assert_eq!(importer.record_sealed(0, entry(9)), Err(Error::DuplicateChunk));
    assert_eq!(importer.record_sealed(3, entry(3)), Err(Error::OutOfRange));
    assert_eq!(importer.finish(), Err(Error::MissingChunk));
}

#[test]
fn manifest_rejects_inconsistent_entries() {
    let sealed = import(&sample(2 * 65_536, 6), [1; 16], &KEY, SIZE);
    let entries: Vec<_> = (0..2).map(|i| *sealed.manifest.entry(i).unwrap()).collect();
    let build = |entries: Vec<ChunkEntry>| Manifest::new(sealed.context, [0; 32], entries);
    assert!(build(entries.clone()).is_ok());
    assert_eq!(build(entries[..1].to_vec()), Err(Error::MissingChunk));
    assert_eq!(build(vec![entries[0], entries[0]]), Err(Error::DuplicateChunk));

    let mut short = entries.clone();
    short[0].payload_len -= 1;
    assert_eq!(build(short), Err(Error::LengthMismatch));
    let mut not_smaller = entries;
    not_smaller[0].codec = Codec::Deflate;
    assert_eq!(build(not_smaller), Err(Error::LengthMismatch));
}

#[test]
fn manifest_decoding_is_strict_and_bound_to_the_file() {
    let sealed = import(&sample(100_000, 7), [1; 16], &KEY, SIZE);
    let bytes = sealed.manifest.encode();
    assert_eq!(Manifest::decode(&bytes, &[1; 16], 1).unwrap(), sealed.manifest);
    assert_eq!(Manifest::decode(&bytes, &[2; 16], 1), Err(Error::InvalidField("file_id")));
    assert_eq!(Manifest::decode(&bytes, &[1; 16], 2), Err(Error::InvalidField("version")));
    let mut longer = bytes.clone();
    longer.push(0);
    assert_eq!(Manifest::decode(&longer, &[1; 16], 1), Err(Error::TrailingBytes));
    for len in 0..bytes.len() {
        assert!(Manifest::decode(&bytes[..len], &[1; 16], 1).is_err());
    }
}

#[test]
fn envelope_rejects_unknown_versions_suites_and_kinds() {
    let object = import(&sample(10, 8), [1; 16], &KEY, SIZE).objects.remove(0);
    let with = |position: usize, value: u8| {
        let mut object = object.clone();
        object[position] = value;
        Envelope::parse(&object, Kind::Chunk)
    };
    assert_eq!(with(0, b'X'), Err(Error::BadMagic));
    assert_eq!(with(3, 2), Err(Error::UnsupportedVersion));
    assert_eq!(with(4, 99), Err(Error::InvalidField("kind")));
    assert_eq!(with(4, 2), Err(Error::UnexpectedKind));
    assert_eq!(with(5, 2), Err(Error::UnsupportedSuite));
    assert_eq!(with(6, 1), Err(Error::InvalidField("reserved")));
    assert_eq!(Envelope::parse(&object[..35], Kind::Chunk), Err(Error::Truncated));
}

fn file_record(name: &str) -> ItemRecord {
    let mut wrapped_key = Envelope::new(Kind::WrappedFileKey, [3; 12]).header().to_vec();
    wrapped_key.extend([5; 48]);
    ItemRecord {
        parent: Some([4; 16]),
        name: name.into(),
        created_ms: 1_700_000_000_000,
        file: Some(FileDetails {
            file_id: [1; 16],
            version: 1,
            original_len: 123_456,
            chunk_size: DEFAULT_CHUNK_SIZE,
            mime: "video/quicktime".into(),
            width: 1920,
            height: 1080,
            duration_ms: 61_000,
            has_thumbnail: true,
            wrapped_key,
        }),
    }
}

#[test]
fn records_round_trip_and_hide_name_lengths() {
    let short = file_record("a.mov");
    let long = file_record(&"n".repeat(200));
    let folder = ItemRecord { parent: None, name: "Kesä".into(), created_ms: 0, file: None };
    for record in [&short, &long, &folder] {
        let bytes = record.encode().unwrap();
        assert_eq!(bytes.len(), RECORD_BUCKET);
        assert_eq!(&ItemRecord::decode(&bytes).unwrap(), record);
    }
}

#[test]
fn records_reject_bad_fields() {
    assert_eq!(file_record("").encode(), Err(Error::InvalidField("name")));
    assert_eq!(file_record("a\nb").encode(), Err(Error::InvalidField("name")));
    assert_eq!(file_record(&"n".repeat(256)).encode(), Err(Error::LimitExceeded("name")));
    let mut record = file_record("a");
    record.file.as_mut().unwrap().mime = "video/mp4\r\nX: y".into();
    assert_eq!(record.encode(), Err(Error::InvalidField("mime")));
    let mut record = file_record("a");
    record.file.as_mut().unwrap().wrapped_key[4] = Kind::Chunk as u8;
    assert_eq!(record.encode(), Err(Error::UnexpectedKind));
    let mut bytes = file_record("a").encode().unwrap();
    *bytes.last_mut().unwrap() = 1;
    assert_eq!(ItemRecord::decode(&bytes), Err(Error::InvalidField("padding")));
}

#[test]
fn plan_limits() {
    assert!(ChunkPlan::new(0, SIZE).is_err());
    assert!(ChunkPlan::new(1, SIZE - 1).is_err());
    assert!(ChunkPlan::new(1, 3 * MIN_CHUNK_SIZE).is_err());
    assert!(ChunkPlan::new(1, MAX_CHUNK_SIZE * 2).is_err());
    assert!(ChunkPlan::new(u64::from(MAX_CHUNK_COUNT) * u64::from(SIZE), SIZE).is_ok());
    assert!(ChunkPlan::new(u64::from(MAX_CHUNK_COUNT) * u64::from(SIZE) + 1, SIZE).is_err());
    assert!(ChunkPlan::new(u64::MAX, MAX_CHUNK_SIZE).is_err());
}

#[test]
fn argon2id_matches_the_reference_implementation() {
    // Produced with OpenSSL through Node.js `crypto.argon2Sync`.
    let params = KdfParams { memory_kib: 19 * 1024, passes: 2, lanes: 1 };
    let key = derive_pin_key(b"493817", &[0x5a; 32], params).unwrap();
    assert_eq!(hex(key.as_slice()), include_str!("argon2id-reference.txt").trim());
    let weak = KdfParams { memory_kib: 8, passes: 1, lanes: 1 };
    assert_eq!(derive_pin_key(b"1", &[0; 32], weak).unwrap_err(), Error::InvalidKdfParameters);
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

proptest! {
    #[test]
    fn ranges_map_to_exactly_the_requested_bytes(
        len in 1u64..5_000_000, a in 0u64..5_000_000, b in 0u64..5_000_000,
    ) {
        let plan = ChunkPlan::new(len, SIZE).unwrap();
        let (start, end) = (a.min(b), a.max(b));
        match plan.map_range(start, end) {
            Ok(slices) => {
                let mut position = start;
                for slice in slices {
                    let span = plan.span(slice.index).unwrap();
                    prop_assert_eq!(span.offset + u64::from(slice.skip), position);
                    prop_assert!(slice.take > 0 && slice.skip + slice.take <= span.len);
                    position += u64::from(slice.take);
                }
                prop_assert_eq!(position, end);
            }
            Err(error) => {
                prop_assert_eq!(error, Error::OutOfRange);
                prop_assert!(start == end || end > len);
            }
        }
    }

    #[test]
    fn padding_is_bounded(len in 1u32..=DEFAULT_CHUNK_SIZE) {
        let padded = padded_len(len, DEFAULT_CHUNK_SIZE);
        prop_assert!(padded >= len && padded <= DEFAULT_CHUNK_SIZE);
        if len >= 4096 {
            prop_assert!(f64::from(padded) <= f64::from(len) * 1.12);
        }
    }

    #[test]
    fn parsers_never_panic(bytes in proptest::collection::vec(any::<u8>(), 0..1200)) {
        let _ = ItemRecord::decode(&bytes);
        let _ = Manifest::decode(&bytes, &[0; 16], 1);
        let _ = Envelope::parse(&bytes, Kind::Chunk);
    }

    #[test]
    fn mutated_records_decode_canonically_or_fail(
        position in 0usize..RECORD_BUCKET, value in any::<u8>(),
    ) {
        let mut bytes = file_record("holiday.mov").encode().unwrap();
        bytes[position] = value;
        if let Ok(record) = ItemRecord::decode(&bytes) {
            prop_assert_eq!(record.encode().unwrap(), bytes);
        }
    }

    #[test]
    fn mutated_manifests_decode_canonically_or_fail(position in 0usize..149, value in any::<u8>()) {
        let mut bytes = import(&sample(100_000, 7), [1; 16], &KEY, SIZE).manifest.encode();
        prop_assert_eq!(bytes.len(), 149);
        bytes[position] = value;
        if let Ok(manifest) = Manifest::decode(&bytes, &[1; 16], 1) {
            prop_assert_eq!(manifest.encode(), bytes);
        }
    }
}
