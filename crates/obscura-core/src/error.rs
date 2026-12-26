use core::fmt;

/// Everything that can go wrong while reading or producing vault data.
///
/// Variants carry no user content, so they are safe to log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Error {
    /// The input does not start with the Obscura magic bytes.
    BadMagic,
    /// The container version is not one this build can read.
    UnsupportedVersion,
    /// The cipher suite is not one this build can read.
    UnsupportedSuite,
    /// The object is valid but is not the kind the caller asked for.
    UnexpectedKind,
    /// The input ended early.
    Truncated,
    /// The input continues after its logical end.
    TrailingBytes,
    /// A field holds a value the format does not allow.
    InvalidField(&'static str),
    /// A value exceeds a limit fixed by the format.
    LimitExceeded(&'static str),
    /// A chunk index or byte range lies outside the file.
    OutOfRange,
    /// Chunks were supplied in the wrong order.
    OutOfOrder,
    /// The same chunk appeared twice.
    DuplicateChunk,
    /// At least one chunk was never supplied.
    MissingChunk,
    /// A chunk or file has a length other than the authenticated one.
    LengthMismatch,
    /// Ciphertext bytes do not match their recorded checksum.
    ChecksumMismatch,
    /// The reconstructed file does not match the original digest.
    DigestMismatch,
    /// Key derivation parameters are outside the allowed range.
    InvalidKdfParameters,
}

impl Error {
    /// A stable, machine-readable identifier for bindings and telemetry-free logs.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::BadMagic => "bad_magic",
            Self::UnsupportedVersion => "unsupported_version",
            Self::UnsupportedSuite => "unsupported_suite",
            Self::UnexpectedKind => "unexpected_kind",
            Self::Truncated => "truncated",
            Self::TrailingBytes => "trailing_bytes",
            Self::InvalidField(_) => "invalid_field",
            Self::LimitExceeded(_) => "limit_exceeded",
            Self::OutOfRange => "out_of_range",
            Self::OutOfOrder => "out_of_order",
            Self::DuplicateChunk => "duplicate_chunk",
            Self::MissingChunk => "missing_chunk",
            Self::LengthMismatch => "length_mismatch",
            Self::ChecksumMismatch => "checksum_mismatch",
            Self::DigestMismatch => "digest_mismatch",
            Self::InvalidKdfParameters => "invalid_kdf_parameters",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidField(field) | Self::LimitExceeded(field) => {
                write!(f, "{}:{field}", self.code())
            }
            _ => f.write_str(self.code()),
        }
    }
}

impl std::error::Error for Error {}
