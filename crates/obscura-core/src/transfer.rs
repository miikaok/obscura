//! Streaming integrity state for import and export. Both hold only a running
//! hash and fixed-size entries, so memory does not grow with the media itself.

use sha2::{Digest, Sha256};

use crate::wire::to_usize;
use crate::{ChunkEntry, Error, FileContext, Manifest, Result};

/// Incremental SHA-256, for comparing an exported copy with a known original.
#[derive(Debug, Default)]
pub struct FileHasher(Sha256);

impl FileHasher {
    /// Adds the next bytes of the file.
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    /// Returns the digest.
    #[must_use]
    pub fn finish(self) -> [u8; 32] {
        self.0.finalize().into()
    }
}

/// Tracks one import from first byte to manifest.
///
/// Plaintext must be absorbed in order, because it feeds the digest of the whole
/// file. Encrypted chunks may be recorded in any order, but only once each.
#[derive(Debug)]
pub struct Importer {
    context: FileContext,
    hash: Sha256,
    absorbed: u32,
    sealed: Vec<Option<ChunkEntry>>,
}

impl Importer {
    /// Starts an import.
    ///
    /// # Errors
    /// Fails when the chunk count does not fit the platform.
    pub fn new(context: FileContext) -> Result<Self> {
        let count = to_usize(context.plan.chunk_count())?;
        Ok(Self { context, hash: Sha256::new(), absorbed: 0, sealed: vec![None; count] })
    }

    /// File identity and layout.
    #[must_use]
    pub const fn context(&self) -> &FileContext {
        &self.context
    }

    /// Adds the next original chunk to the file digest.
    ///
    /// # Errors
    /// Fails when a chunk is repeated, skipped or has the wrong length.
    pub fn absorb(&mut self, index: u32, original: &[u8]) -> Result<()> {
        absorb(&self.context, &mut self.hash, &mut self.absorbed, index, original)
    }

    /// Records an encrypted chunk.
    ///
    /// # Errors
    /// Fails when the index is out of range or was already recorded.
    pub fn record_sealed(&mut self, index: u32, entry: ChunkEntry) -> Result<()> {
        let slot = self.sealed.get_mut(to_usize(index)?).ok_or(Error::OutOfRange)?;
        if slot.is_some() {
            return Err(Error::DuplicateChunk);
        }
        *slot = Some(entry);
        Ok(())
    }

    /// Completes the import and returns the manifest.
    ///
    /// # Errors
    /// Fails unless every chunk was absorbed and recorded.
    pub fn finish(self) -> Result<Manifest> {
        if self.absorbed != self.context.plan.chunk_count() {
            return Err(Error::MissingChunk);
        }
        let chunks =
            self.sealed.into_iter().collect::<Option<Vec<_>>>().ok_or(Error::MissingChunk)?;
        Manifest::new(self.context, self.hash.finalize().into(), chunks)
    }
}

/// Confirms that an exported file equals the original, byte for byte.
#[derive(Debug)]
pub struct ExportVerifier {
    context: FileContext,
    expected: [u8; 32],
    hash: Sha256,
    absorbed: u32,
}

impl ExportVerifier {
    /// Starts verifying an export of the file described by `manifest`.
    #[must_use]
    pub fn new(manifest: &Manifest) -> Self {
        Self {
            context: *manifest.context(),
            expected: *manifest.digest(),
            hash: Sha256::new(),
            absorbed: 0,
        }
    }

    /// Adds the next decrypted, decoded chunk.
    ///
    /// # Errors
    /// Fails when a chunk is repeated, skipped or has the wrong length.
    pub fn absorb(&mut self, index: u32, original: &[u8]) -> Result<()> {
        absorb(&self.context, &mut self.hash, &mut self.absorbed, index, original)
    }

    /// Completes the export.
    ///
    /// # Errors
    /// Fails when chunks are missing or the digest differs from the original.
    pub fn finish(self) -> Result<[u8; 32]> {
        if self.absorbed != self.context.plan.chunk_count() {
            return Err(Error::MissingChunk);
        }
        let digest: [u8; 32] = self.hash.finalize().into();
        if digest != self.expected {
            return Err(Error::DigestMismatch);
        }
        Ok(digest)
    }
}

fn absorb(
    context: &FileContext,
    hash: &mut Sha256,
    absorbed: &mut u32,
    index: u32,
    original: &[u8],
) -> Result<()> {
    let span = context.plan.span(index)?;
    if index < *absorbed {
        return Err(Error::DuplicateChunk);
    }
    if index > *absorbed {
        return Err(Error::OutOfOrder);
    }
    if original.len() != to_usize(span.len)? {
        return Err(Error::LengthMismatch);
    }
    hash.update(original);
    *absorbed = absorbed.checked_add(1).ok_or(Error::OutOfRange)?;
    Ok(())
}
