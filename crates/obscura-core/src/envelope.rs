use crate::wire::Reader;
use crate::{Error, Result};

const MAGIC: [u8; 3] = *b"OBS";

/// Container version written by this build.
pub const FORMAT_VERSION: u8 = 1;
/// AES-GCM nonce length.
pub const NONCE_LEN: usize = 12;
/// AES-GCM tag length.
pub const TAG_LEN: usize = 16;
/// Length of the plaintext header in front of every ciphertext.
pub const HEADER_LEN: usize = PREFIX_LEN + NONCE_LEN;
/// Bytes an envelope adds to its plaintext.
pub const OVERHEAD: usize = HEADER_LEN + TAG_LEN;

pub(crate) const PREFIX_LEN: usize = 8;

/// What an encrypted object contains. Part of the authenticated prefix, so an
/// object of one kind can never be opened as another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Kind {
    /// One chunk of an original file.
    Chunk = 1,
    /// The integrity manifest of one file version.
    Manifest = 2,
    /// A generated thumbnail.
    Thumbnail = 3,
    /// Names, folder relationships and media details of one item.
    Record = 4,
    /// A file key, wrapped by the vault.
    WrappedFileKey = 5,
    /// The vault key, wrapped for one enrolled device.
    WrappedVaultKeyDevice = 6,
    /// The vault key, wrapped by the recovery secret.
    WrappedVaultKeyRecovery = 7,
    /// What one device remembers about the vault. Never leaves the device.
    DeviceMemory = 8,
    /// How one device signs in to the storage. Never leaves the device.
    StorageAccess = 9,
}

impl TryFrom<u8> for Kind {
    type Error = Error;

    fn try_from(value: u8) -> Result<Self> {
        Ok(match value {
            1 => Self::Chunk,
            2 => Self::Manifest,
            3 => Self::Thumbnail,
            4 => Self::Record,
            5 => Self::WrappedFileKey,
            6 => Self::WrappedVaultKeyDevice,
            7 => Self::WrappedVaultKeyRecovery,
            8 => Self::DeviceMemory,
            9 => Self::StorageAccess,
            _ => return Err(Error::InvalidField("kind")),
        })
    }
}

/// Cryptographic algorithms used by an object. New suites get new numbers; old
/// numbers are never reused, which is what makes algorithm migration possible.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[repr(u8)]
pub enum Suite {
    /// AES-256-GCM, HKDF-SHA-256, HMAC-SHA-256 and SHA-256.
    #[default]
    Aes256GcmSha256 = 1,
}

impl TryFrom<u8> for Suite {
    type Error = Error;

    fn try_from(value: u8) -> Result<Self> {
        match value {
            1 => Ok(Self::Aes256GcmSha256),
            _ => Err(Error::UnsupportedSuite),
        }
    }
}

/// The parsed header of an encrypted object.
///
/// Layout: `"OBS" | version u8 | kind u8 | suite u8 | reserved u16 = 0 | nonce [12]`
/// followed by the ciphertext and its 16-byte tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Envelope {
    /// Object kind.
    pub kind: Kind,
    /// Cipher suite.
    pub suite: Suite,
    /// AES-GCM nonce.
    pub nonce: [u8; NONCE_LEN],
}

impl Envelope {
    /// Describes a new object in the current version and suite.
    #[must_use]
    pub const fn new(kind: Kind, nonce: [u8; NONCE_LEN]) -> Self {
        Self { kind, suite: Suite::Aes256GcmSha256, nonce }
    }

    /// Encodes the header that precedes the ciphertext.
    #[must_use]
    pub fn header(&self) -> [u8; HEADER_LEN] {
        let mut out = [0u8; HEADER_LEN];
        let (prefix, nonce) = out.split_at_mut(PREFIX_LEN);
        prefix.copy_from_slice(&prefix_bytes(self.kind, self.suite));
        nonce.copy_from_slice(&self.nonce);
        out
    }

    /// Parses an object header and checks that a tag can follow it. The
    /// ciphertext starts at [`HEADER_LEN`].
    ///
    /// # Errors
    /// Fails when the header is malformed or the object is not of kind `expected`.
    pub fn parse(object: &[u8], expected: Kind) -> Result<Self> {
        let mut reader = Reader::new(object);
        if reader.array::<3>()? != MAGIC {
            return Err(Error::BadMagic);
        }
        if reader.u8()? != FORMAT_VERSION {
            return Err(Error::UnsupportedVersion);
        }
        let kind = Kind::try_from(reader.u8()?)?;
        let suite = Suite::try_from(reader.u8()?)?;
        if reader.u16()? != 0 {
            return Err(Error::InvalidField("reserved"));
        }
        if kind != expected {
            return Err(Error::UnexpectedKind);
        }
        let nonce = reader.array()?;
        reader.take(TAG_LEN)?;
        Ok(Self { kind, suite, nonce })
    }
}

/// The part of the header that is authenticated as associated data.
pub(crate) fn prefix_bytes(kind: Kind, suite: Suite) -> [u8; PREFIX_LEN] {
    let [m0, m1, m2] = MAGIC;
    [m0, m1, m2, FORMAT_VERSION, kind as u8, suite as u8, 0, 0]
}
