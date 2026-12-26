//! Obscura Core: the platform-independent part of the Obscura vault.
//!
//! This crate owns the *format*: how a file is divided into chunks, which bytes
//! are authenticated with each chunk, how the integrity manifest is laid out and
//! how a playback range maps to chunks. It performs no I/O and no AES. The host
//! (Web Crypto in the browser, CryptoKit in a native client) encrypts and
//! decrypts, using exactly the nonces and associated data this crate prescribes.
//!
//! Every parser treats its input as hostile: it is strict, bounded and returns
//! an [`Error`] instead of panicking.

#![forbid(unsafe_code)]

mod context;
mod envelope;
mod error;
mod kdf;
mod labels;
mod manifest;
mod plan;
mod record;
mod transfer;
mod wire;

pub use context::{
    FileContext, NONCE_DIGEST_LEN, device_memory_aad, record_aad, storage_access_aad,
    vault_key_aad, wrapped_file_key_aad,
};
pub use envelope::{
    Envelope, FORMAT_VERSION, HEADER_LEN, Kind, NONCE_LEN, OVERHEAD, Suite, TAG_LEN,
};
pub use error::Error;
pub use kdf::{KdfParams, derive_pin_key};
pub use labels::KeyLabel;
pub use manifest::{ChunkEntry, Codec, Manifest};
pub use plan::{
    ChunkPlan, ChunkSpan, DEFAULT_CHUNK_SIZE, MAX_CHUNK_COUNT, MAX_CHUNK_SIZE, MIN_CHUNK_SIZE,
    RangeSlice, padded_len,
};
pub use record::{FileDetails, ItemKind, ItemRecord, MAX_NAME_BYTES, RECORD_BUCKET};
pub use transfer::{ExportVerifier, FileHasher, Importer};

/// A 128-bit random identifier. Opaque to the storage.
pub type Id = [u8; 16];

/// Result alias used throughout the crate.
pub type Result<T> = core::result::Result<T, Error>;
