//! Associated data and nonce inputs. These functions define what every
//! ciphertext is bound to, so changing any of them is a format change.

use crate::envelope::prefix_bytes;
use crate::{ChunkPlan, Error, Id, Kind, Result, Suite};

const NONCE_LABEL: &[u8] = b"obscura/v1/nonce";

/// Length of the plaintext digest that feeds the nonce derivation.
pub const NONCE_DIGEST_LEN: usize = 32;

/// Identity and shape of one immutable file version. All of it is authenticated
/// with every chunk, so a chunk cannot move to another file, version or
/// position, and the length and chunk count cannot change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileContext {
    /// Random file identifier.
    pub file_id: Id,
    /// File version, starting at 1.
    pub version: u32,
    /// Chunk layout.
    pub plan: ChunkPlan,
}

impl FileContext {
    /// Describes a file version.
    ///
    /// # Errors
    /// Fails when `version` is zero.
    pub const fn new(file_id: Id, version: u32, plan: ChunkPlan) -> Result<Self> {
        if version == 0 {
            return Err(Error::InvalidField("version"));
        }
        Ok(Self { file_id, version, plan })
    }

    /// HKDF salt for the keys derived from this version's file key.
    #[must_use]
    pub fn key_salt(&self) -> Vec<u8> {
        let mut salt = self.file_id.to_vec();
        salt.extend_from_slice(&self.version.to_be_bytes());
        salt
    }

    /// Associated data for the chunk at `index`.
    ///
    /// # Errors
    /// Fails when `index` is not a chunk of this file.
    pub fn chunk_aad(&self, index: u32) -> Result<Vec<u8>> {
        self.plan.span(index)?;
        let mut aad = self.object_aad(Kind::Chunk);
        aad.extend_from_slice(&self.plan.original_len().to_be_bytes());
        aad.extend_from_slice(&self.plan.chunk_size().to_be_bytes());
        aad.extend_from_slice(&self.plan.chunk_count().to_be_bytes());
        aad.extend_from_slice(&index.to_be_bytes());
        Ok(aad)
    }

    /// Associated data for the manifest.
    #[must_use]
    pub fn manifest_aad(&self) -> Vec<u8> {
        self.object_aad(Kind::Manifest)
    }

    /// Associated data for the thumbnail.
    #[must_use]
    pub fn thumbnail_aad(&self) -> Vec<u8> {
        self.object_aad(Kind::Thumbnail)
    }

    /// Input to `HMAC-SHA-256(nonce key, ·)`; the first 12 output bytes are the
    /// nonce of the object.
    ///
    /// `plaintext_digest` is the SHA-256 digest of the exact bytes handed to
    /// AES-GCM. Retrying the same bytes therefore reproduces the same
    /// ciphertext, while different bytes get a different nonce, so a retry can
    /// never reuse a nonce for new content.
    ///
    /// # Errors
    /// Fails for kinds that are not encrypted under a file key, and for indexes
    /// outside the file.
    pub fn nonce_input(
        &self,
        kind: Kind,
        index: u32,
        plaintext_digest: &[u8; NONCE_DIGEST_LEN],
    ) -> Result<Vec<u8>> {
        match kind {
            Kind::Chunk => {
                self.plan.span(index)?;
            }
            Kind::Manifest | Kind::Thumbnail if index == 0 => {}
            Kind::Manifest | Kind::Thumbnail => return Err(Error::OutOfRange),
            _ => return Err(Error::UnexpectedKind),
        }
        let mut input = NONCE_LABEL.to_vec();
        input.extend_from_slice(&self.object_aad(kind));
        input.extend_from_slice(&index.to_be_bytes());
        input.extend_from_slice(plaintext_digest);
        Ok(input)
    }

    fn object_aad(&self, kind: Kind) -> Vec<u8> {
        let mut aad = Vec::with_capacity(48);
        aad.extend_from_slice(&prefix_bytes(kind, Suite::default()));
        aad.extend_from_slice(&self.file_id);
        aad.extend_from_slice(&self.version.to_be_bytes());
        aad
    }
}

/// Associated data for an item record. Binding the revision stops the storage
/// from presenting an old record under a new revision number.
#[must_use]
pub fn record_aad(vault_id: &Id, record_id: &Id, revision: u32) -> Vec<u8> {
    let mut aad = prefix_bytes(Kind::Record, Suite::default()).to_vec();
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(record_id);
    aad.extend_from_slice(&revision.to_be_bytes());
    aad
}

/// Associated data for what a device remembers about the vault.
#[must_use]
pub fn device_memory_aad(vault_id: &Id) -> Vec<u8> {
    let mut aad = prefix_bytes(Kind::DeviceMemory, Suite::default()).to_vec();
    aad.extend_from_slice(vault_id);
    aad
}

/// Associated data for the storage credentials that a device keeps.
#[must_use]
pub fn storage_access_aad(vault_id: &Id, enrollment_id: &Id) -> Vec<u8> {
    let mut aad = prefix_bytes(Kind::StorageAccess, Suite::default()).to_vec();
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(enrollment_id);
    aad
}

/// Associated data for a wrapped file key.
#[must_use]
pub fn wrapped_file_key_aad(vault_id: &Id, file_id: &Id, version: u32) -> Vec<u8> {
    let mut aad = prefix_bytes(Kind::WrappedFileKey, Suite::default()).to_vec();
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(file_id);
    aad.extend_from_slice(&version.to_be_bytes());
    aad
}

/// Associated data for a wrapped vault key. `holder_id` is the enrollment for a
/// device copy, or the public recovery identifier for the recovery copy.
///
/// # Errors
/// Fails when `kind` is not one of the wrapped vault key kinds.
pub fn vault_key_aad(kind: Kind, vault_id: &Id, holder_id: &Id) -> Result<Vec<u8>> {
    if !matches!(kind, Kind::WrappedVaultKeyDevice | Kind::WrappedVaultKeyRecovery) {
        return Err(Error::UnexpectedKind);
    }
    let mut aad = prefix_bytes(kind, Suite::default()).to_vec();
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(holder_id);
    Ok(aad)
}
