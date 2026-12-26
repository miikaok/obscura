use std::collections::HashSet;

use crate::envelope::OVERHEAD;
use crate::wire::{Reader, to_usize};
use crate::{ChunkPlan, Error, FileContext, Id, Result, padded_len};

const MAGIC: [u8; 4] = *b"OBSM";
const SCHEMA: u16 = 1;
const DIGEST_SHA256: u8 = 1;
const ENTRY_LEN: usize = 37;

/// Lossless coding applied to a chunk before encryption.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Codec {
    /// The payload is the original bytes.
    Raw = 0,
    /// The payload is a raw DEFLATE stream (RFC 1951) of the original bytes.
    Deflate = 1,
}

impl TryFrom<u8> for Codec {
    type Error = Error;

    fn try_from(value: u8) -> Result<Self> {
        match value {
            0 => Ok(Self::Raw),
            1 => Ok(Self::Deflate),
            _ => Err(Error::InvalidField("codec")),
        }
    }
}

/// What the manifest records about one encrypted chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkEntry {
    /// Coding of the payload.
    pub codec: Codec,
    /// Payload length before padding.
    pub payload_len: u32,
    /// SHA-256 of the complete encrypted object, header and tag included.
    pub checksum: [u8; 32],
}

/// The integrity manifest of one immutable file version. It is encrypted before
/// it leaves the device and fixes the length, chunk count, chunk order and the
/// digest of the original file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    context: FileContext,
    digest: [u8; 32],
    chunks: Vec<ChunkEntry>,
}

impl Manifest {
    /// Assembles and validates a manifest.
    ///
    /// # Errors
    /// Fails when the entries do not describe exactly the chunks of the file.
    pub fn new(context: FileContext, digest: [u8; 32], chunks: Vec<ChunkEntry>) -> Result<Self> {
        let expected = to_usize(context.plan.chunk_count())?;
        if chunks.len() != expected {
            return Err(Error::MissingChunk);
        }
        let mut seen = HashSet::with_capacity(chunks.len());
        for (index, entry) in (0u32..).zip(&chunks) {
            let original = context.plan.span(index)?.len;
            let length_ok = match entry.codec {
                Codec::Raw => entry.payload_len == original,
                Codec::Deflate => (1..original).contains(&entry.payload_len),
            };
            if !length_ok {
                return Err(Error::LengthMismatch);
            }
            if !seen.insert(entry.checksum) {
                return Err(Error::DuplicateChunk);
            }
        }
        Ok(Self { context, digest, chunks })
    }

    /// File identity and layout.
    #[must_use]
    pub const fn context(&self) -> &FileContext {
        &self.context
    }

    /// SHA-256 of the original file.
    #[must_use]
    pub const fn digest(&self) -> &[u8; 32] {
        &self.digest
    }

    /// Entry for one chunk.
    ///
    /// # Errors
    /// Fails when `index` is not a chunk of this file.
    pub fn entry(&self, index: u32) -> Result<&ChunkEntry> {
        self.chunks.get(to_usize(index)?).ok_or(Error::OutOfRange)
    }

    /// Exact size of the encrypted object that holds the chunk.
    ///
    /// # Errors
    /// Fails when `index` is not a chunk of this file.
    pub fn sealed_len(&self, index: u32) -> Result<usize> {
        let padded = padded_len(self.entry(index)?.payload_len, self.context.plan.chunk_size());
        to_usize(padded)?.checked_add(OVERHEAD).ok_or(Error::LimitExceeded("sealed_len"))
    }

    /// Checks a downloaded object against the manifest before it is decrypted.
    /// The tag check during decryption still follows; this catches transfer
    /// damage and swapped objects early and names the cause.
    ///
    /// # Errors
    /// Fails on any difference in length or checksum.
    pub fn verify_sealed(&self, index: u32, len: usize, checksum: &[u8; 32]) -> Result<()> {
        if len != self.sealed_len(index)? {
            return Err(Error::LengthMismatch);
        }
        if checksum != &self.entry(index)?.checksum {
            return Err(Error::ChecksumMismatch);
        }
        Ok(())
    }

    /// Canonical encoding.
    #[must_use]
    pub fn encode(&self) -> Vec<u8> {
        let plan = &self.context.plan;
        let mut out =
            Vec::with_capacity(self.chunks.len().saturating_mul(ENTRY_LEN).saturating_add(75));
        out.extend_from_slice(&MAGIC);
        out.extend_from_slice(&SCHEMA.to_be_bytes());
        out.extend_from_slice(&self.context.file_id);
        out.extend_from_slice(&self.context.version.to_be_bytes());
        out.extend_from_slice(&plan.original_len().to_be_bytes());
        out.extend_from_slice(&plan.chunk_size().to_be_bytes());
        out.extend_from_slice(&plan.chunk_count().to_be_bytes());
        out.push(DIGEST_SHA256);
        out.extend_from_slice(&self.digest);
        for entry in &self.chunks {
            out.push(entry.codec as u8);
            out.extend_from_slice(&entry.payload_len.to_be_bytes());
            out.extend_from_slice(&entry.checksum);
        }
        out
    }

    /// Parses a decrypted manifest and checks that it belongs to `file_id` and
    /// `version`.
    ///
    /// # Errors
    /// Fails on any deviation from the canonical encoding.
    pub fn decode(bytes: &[u8], file_id: &Id, version: u32) -> Result<Self> {
        let mut reader = Reader::new(bytes);
        if reader.array::<4>()? != MAGIC {
            return Err(Error::BadMagic);
        }
        if reader.u16()? != SCHEMA {
            return Err(Error::UnsupportedVersion);
        }
        if reader.array::<16>()? != *file_id {
            return Err(Error::InvalidField("file_id"));
        }
        if reader.u32()? != version {
            return Err(Error::InvalidField("version"));
        }
        let original_len = reader.u64()?;
        let chunk_size = reader.u32()?;
        let plan = ChunkPlan::new(original_len, chunk_size)?;
        if reader.u32()? != plan.chunk_count() {
            return Err(Error::InvalidField("chunk_count"));
        }
        if reader.u8()? != DIGEST_SHA256 {
            return Err(Error::InvalidField("digest_algorithm"));
        }
        let digest = reader.array()?;
        let mut chunks = Vec::new();
        for _ in 0..plan.chunk_count() {
            chunks.push(ChunkEntry {
                codec: Codec::try_from(reader.u8()?)?,
                payload_len: reader.u32()?,
                checksum: reader.array()?,
            });
        }
        reader.finish()?;
        Self::new(FileContext::new(*file_id, version, plan)?, digest, chunks)
    }
}
