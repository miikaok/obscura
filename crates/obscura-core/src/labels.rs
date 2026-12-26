/// Domain-separation labels for every derived key. Used as the HKDF `info`
/// parameter (or, for [`Self::PinBinding`], as the HMAC message prefix).
///
/// Each label names one purpose; no key is ever used for two purposes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyLabel {
    /// File key to chunk encryption key.
    FileChunk,
    /// File key to manifest encryption key.
    FileManifest,
    /// File key to thumbnail encryption key.
    FileThumbnail,
    /// File key to nonce derivation key.
    FileNonce,
    /// Vault key to record encryption key.
    VaultRecord,
    /// Vault key to file key wrapping key.
    VaultFileWrap,
    /// Recovery secret to public recovery identifier.
    RecoveryId,
    /// Recovery secret to vault key wrapping key.
    RecoveryWrap,
    /// Mixes the stretched PIN with the browser-held device key.
    PinBinding,
    /// All unlock factors to the device wrapping key.
    DeviceWrap,
    /// Vault key to the key for what a device remembers about the vault.
    VaultMemory,
    /// Vault key to the key for the storage credentials of a device.
    VaultStorage,
}

impl KeyLabel {
    /// Every label, in a fixed order.
    pub const ALL: [Self; 12] = [
        Self::FileChunk,
        Self::FileManifest,
        Self::FileThumbnail,
        Self::FileNonce,
        Self::VaultRecord,
        Self::VaultFileWrap,
        Self::RecoveryId,
        Self::RecoveryWrap,
        Self::PinBinding,
        Self::DeviceWrap,
        Self::VaultMemory,
        Self::VaultStorage,
    ];

    /// The label text. Changing one is a format change.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FileChunk => "obscura/v1/file/chunk",
            Self::FileManifest => "obscura/v1/file/manifest",
            Self::FileThumbnail => "obscura/v1/file/thumbnail",
            Self::FileNonce => "obscura/v1/file/nonce",
            Self::VaultRecord => "obscura/v1/vault/record",
            Self::VaultFileWrap => "obscura/v1/vault/file-wrap",
            Self::RecoveryId => "obscura/v1/recovery/id",
            Self::RecoveryWrap => "obscura/v1/recovery/wrap",
            Self::PinBinding => "obscura/v1/device/pin-binding",
            Self::DeviceWrap => "obscura/v1/device/wrap",
            Self::VaultMemory => "obscura/v1/vault/memory",
            Self::VaultStorage => "obscura/v1/vault/storage",
        }
    }
}
