//! Browser bindings for `obscura-core`.
//!
//! Only type conversion happens here. File keys and the vault key never enter
//! WASM memory: Web Crypto holds them. The one secret that does is the PIN,
//! which is stretched in a worker that is terminated right after.

use obscura_core as core;
use wasm_bindgen::prelude::*;

type JsResult<T> = Result<T, JsError>;

fn fail(error: core::Error) -> JsError {
    JsError::new(&error.to_string())
}

fn id(bytes: &[u8]) -> JsResult<core::Id> {
    bytes.try_into().map_err(|_| fail(core::Error::InvalidField("id")))
}

fn digest(bytes: &[u8]) -> JsResult<[u8; 32]> {
    bytes.try_into().map_err(|_| fail(core::Error::InvalidField("digest")))
}

/// Converts a JavaScript number to a byte count without silent rounding.
fn length(value: f64) -> JsResult<u64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if value.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(&value) {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        Ok(value as u64)
    } else {
        Err(fail(core::Error::OutOfRange))
    }
}

/// Object kinds, as in the container header.
#[wasm_bindgen]
#[derive(Clone, Copy)]
pub enum Kind {
    /// One chunk of an original file.
    Chunk = 1,
    /// The integrity manifest.
    Manifest = 2,
    /// A thumbnail.
    Thumbnail = 3,
    /// An item record.
    Record = 4,
    /// A wrapped file key.
    WrappedFileKey = 5,
    /// The vault key wrapped for a device.
    WrappedVaultKeyDevice = 6,
    /// The vault key wrapped by the recovery secret.
    WrappedVaultKeyRecovery = 7,
    /// What one device remembers about the vault.
    DeviceMemory = 8,
    /// How one device signs in to the storage.
    StorageAccess = 9,
}

impl From<Kind> for core::Kind {
    fn from(kind: Kind) -> Self {
        match kind {
            Kind::Chunk => Self::Chunk,
            Kind::Manifest => Self::Manifest,
            Kind::Thumbnail => Self::Thumbnail,
            Kind::Record => Self::Record,
            Kind::WrappedFileKey => Self::WrappedFileKey,
            Kind::WrappedVaultKeyDevice => Self::WrappedVaultKeyDevice,
            Kind::WrappedVaultKeyRecovery => Self::WrappedVaultKeyRecovery,
            Kind::DeviceMemory => Self::DeviceMemory,
            Kind::StorageAccess => Self::StorageAccess,
        }
    }
}

/// Default chunk size for new files.
#[wasm_bindgen(js_name = defaultChunkSize)]
pub fn default_chunk_size() -> u32 {
    core::DEFAULT_CHUNK_SIZE
}

/// All key derivation labels, in the order of `KeyLabel::ALL`.
#[wasm_bindgen(js_name = keyLabels)]
pub fn key_labels() -> Vec<String> {
    core::KeyLabel::ALL.iter().map(|label| label.as_str().to_owned()).collect()
}

/// Encodes the header of a new encrypted object.
#[wasm_bindgen(js_name = envelopeHeader)]
pub fn envelope_header(kind: Kind, nonce: &[u8]) -> JsResult<Vec<u8>> {
    let nonce = nonce.try_into().map_err(|_| fail(core::Error::InvalidField("nonce")))?;
    Ok(core::Envelope::new(kind.into(), nonce).header().to_vec())
}

/// Validates the header of an encrypted object and returns its nonce. Pass only
/// the first `envelopeOverhead()` bytes, so the ciphertext is not copied.
#[wasm_bindgen(js_name = envelopeNonce)]
pub fn envelope_nonce(prefix: &[u8], expected: Kind) -> JsResult<Vec<u8>> {
    Ok(core::Envelope::parse(prefix, expected.into()).map_err(fail)?.nonce.to_vec())
}

/// Header plus tag length.
#[wasm_bindgen(js_name = envelopeOverhead)]
pub fn envelope_overhead() -> usize {
    core::OVERHEAD
}

/// Associated data for an item record.
#[wasm_bindgen(js_name = recordAad)]
pub fn record_aad(vault_id: &[u8], record_id: &[u8], revision: u32) -> JsResult<Vec<u8>> {
    Ok(core::record_aad(&id(vault_id)?, &id(record_id)?, revision))
}

/// Associated data for what a device remembers about the vault.
#[wasm_bindgen(js_name = deviceMemoryAad)]
pub fn device_memory_aad(vault_id: &[u8]) -> JsResult<Vec<u8>> {
    Ok(core::device_memory_aad(&id(vault_id)?))
}

/// Associated data for the storage credentials that a device keeps.
#[wasm_bindgen(js_name = storageAccessAad)]
pub fn storage_access_aad(vault_id: &[u8], enrollment_id: &[u8]) -> JsResult<Vec<u8>> {
    Ok(core::storage_access_aad(&id(vault_id)?, &id(enrollment_id)?))
}

/// Associated data for a wrapped file key.
#[wasm_bindgen(js_name = wrappedFileKeyAad)]
pub fn wrapped_file_key_aad(vault_id: &[u8], file_id: &[u8], version: u32) -> JsResult<Vec<u8>> {
    Ok(core::wrapped_file_key_aad(&id(vault_id)?, &id(file_id)?, version))
}

/// Associated data for a wrapped vault key.
#[wasm_bindgen(js_name = vaultKeyAad)]
pub fn vault_key_aad(kind: Kind, vault_id: &[u8], holder_id: &[u8]) -> JsResult<Vec<u8>> {
    core::vault_key_aad(kind.into(), &id(vault_id)?, &id(holder_id)?).map_err(fail)
}

/// Stretches a PIN with Argon2id.
#[wasm_bindgen(js_name = derivePinKey)]
pub fn derive_pin_key(
    pin: &[u8],
    salt: &[u8],
    memory_kib: u32,
    passes: u32,
    lanes: u32,
) -> JsResult<Vec<u8>> {
    let params = core::KdfParams { memory_kib, passes, lanes };
    Ok(core::derive_pin_key(pin, salt, params).map_err(fail)?.to_vec())
}

/// Identity and chunk layout of one file version.
#[wasm_bindgen]
#[derive(Clone, Copy)]
pub struct FileContext(core::FileContext);

#[wasm_bindgen]
impl FileContext {
    /// Plans a file.
    #[wasm_bindgen(constructor)]
    pub fn new(file_id: &[u8], version: u32, original_len: f64, chunk_size: u32) -> JsResult<Self> {
        let plan = core::ChunkPlan::new(length(original_len)?, chunk_size).map_err(fail)?;
        core::FileContext::new(id(file_id)?, version, plan).map(Self).map_err(fail)
    }

    /// Number of chunks.
    #[wasm_bindgen(getter, js_name = chunkCount)]
    pub fn chunk_count(&self) -> u32 {
        self.0.plan.chunk_count()
    }

    /// Nominal chunk size.
    #[wasm_bindgen(getter, js_name = chunkSize)]
    pub fn chunk_size(&self) -> u32 {
        self.0.plan.chunk_size()
    }

    /// Length of the original file.
    #[wasm_bindgen(getter, js_name = originalLength)]
    #[allow(clippy::cast_precision_loss)]
    pub fn original_length(&self) -> f64 {
        self.0.plan.original_len() as f64
    }

    /// Offset of a chunk in the original file.
    #[wasm_bindgen(js_name = chunkOffset)]
    #[allow(clippy::cast_precision_loss)]
    pub fn chunk_offset(&self, index: u32) -> JsResult<f64> {
        Ok(self.0.plan.span(index).map_err(fail)?.offset as f64)
    }

    /// Number of original bytes in a chunk.
    #[wasm_bindgen(js_name = chunkLength)]
    pub fn chunk_length(&self, index: u32) -> JsResult<u32> {
        Ok(self.0.plan.span(index).map_err(fail)?.len)
    }

    /// Length a payload is padded to before encryption.
    #[wasm_bindgen(js_name = paddedLength)]
    pub fn padded_length(&self, payload_len: u32) -> u32 {
        core::padded_len(payload_len, self.0.plan.chunk_size())
    }

    /// HKDF salt for this version's keys.
    #[wasm_bindgen(js_name = keySalt)]
    pub fn key_salt(&self) -> Vec<u8> {
        self.0.key_salt()
    }

    /// Associated data for a chunk, the manifest or the thumbnail.
    pub fn aad(&self, kind: Kind, index: u32) -> JsResult<Vec<u8>> {
        match kind {
            Kind::Chunk => self.0.chunk_aad(index).map_err(fail),
            Kind::Manifest => Ok(self.0.manifest_aad()),
            Kind::Thumbnail => Ok(self.0.thumbnail_aad()),
            _ => Err(fail(core::Error::UnexpectedKind)),
        }
    }

    /// Input to the nonce HMAC.
    #[wasm_bindgen(js_name = nonceInput)]
    pub fn nonce_input(&self, kind: Kind, index: u32, frame_digest: &[u8]) -> JsResult<Vec<u8>> {
        self.0.nonce_input(kind.into(), index, &digest(frame_digest)?).map_err(fail)
    }

    /// Chunks covering `start..end`, flattened as `[index, skip, take, …]`.
    #[wasm_bindgen(js_name = mapRange)]
    pub fn map_range(&self, start: f64, end: f64) -> JsResult<Vec<u32>> {
        let slices = self.0.plan.map_range(length(start)?, length(end)?).map_err(fail)?;
        Ok(slices.flat_map(|slice| [slice.index, slice.skip, slice.take]).collect())
    }
}

/// Integrity state of one import.
#[wasm_bindgen]
pub struct Importer(core::Importer);

#[wasm_bindgen]
impl Importer {
    /// Starts an import.
    #[wasm_bindgen(constructor)]
    pub fn new(context: &FileContext) -> JsResult<Self> {
        core::Importer::new(context.0).map(Self).map_err(fail)
    }

    /// Adds the next original chunk to the file digest.
    pub fn absorb(&mut self, index: u32, original: &[u8]) -> JsResult<()> {
        self.0.absorb(index, original).map_err(fail)
    }

    /// Records an encrypted chunk.
    #[wasm_bindgen(js_name = recordSealed)]
    pub fn record_sealed(
        &mut self,
        index: u32,
        codec: u8,
        payload_len: u32,
        checksum: &[u8],
    ) -> JsResult<()> {
        let codec = core::Codec::try_from(codec).map_err(fail)?;
        let entry = core::ChunkEntry { codec, payload_len, checksum: digest(checksum)? };
        self.0.record_sealed(index, entry).map_err(fail)
    }

    /// Completes the import and returns the encoded manifest.
    pub fn finish(self) -> JsResult<Vec<u8>> {
        Ok(self.0.finish().map_err(fail)?.encode())
    }
}

/// A validated integrity manifest.
#[wasm_bindgen]
pub struct Manifest(core::Manifest);

#[wasm_bindgen]
impl Manifest {
    /// Parses a decrypted manifest.
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: &[u8], file_id: &[u8], version: u32) -> JsResult<Self> {
        core::Manifest::decode(bytes, &id(file_id)?, version).map(Self).map_err(fail)
    }

    /// File identity and layout.
    #[wasm_bindgen(getter)]
    pub fn context(&self) -> FileContext {
        FileContext(*self.0.context())
    }

    /// SHA-256 of the original file.
    #[wasm_bindgen(getter)]
    pub fn digest(&self) -> Vec<u8> {
        self.0.digest().to_vec()
    }

    /// Codec of a chunk: 0 raw, 1 deflate.
    pub fn codec(&self, index: u32) -> JsResult<u8> {
        Ok(self.0.entry(index).map_err(fail)?.codec as u8)
    }

    /// Payload length of a chunk before padding.
    #[wasm_bindgen(js_name = payloadLength)]
    pub fn payload_length(&self, index: u32) -> JsResult<u32> {
        Ok(self.0.entry(index).map_err(fail)?.payload_len)
    }

    /// Checks a downloaded object before decryption.
    #[wasm_bindgen(js_name = verifySealed)]
    pub fn verify_sealed(&self, index: u32, len: usize, checksum: &[u8]) -> JsResult<()> {
        self.0.verify_sealed(index, len, &digest(checksum)?).map_err(fail)
    }
}

/// Integrity state of one export.
#[wasm_bindgen]
pub struct ExportVerifier(core::ExportVerifier);

#[wasm_bindgen]
impl ExportVerifier {
    /// Starts verifying an export.
    #[wasm_bindgen(constructor)]
    pub fn new(manifest: &Manifest) -> Self {
        Self(core::ExportVerifier::new(&manifest.0))
    }

    /// Adds the next original chunk.
    pub fn absorb(&mut self, index: u32, original: &[u8]) -> JsResult<()> {
        self.0.absorb(index, original).map_err(fail)
    }

    /// Completes the export and returns the verified digest.
    pub fn finish(self) -> JsResult<Vec<u8>> {
        Ok(self.0.finish().map_err(fail)?.to_vec())
    }
}

/// Incremental SHA-256 of a file chosen by the user.
#[wasm_bindgen]
#[derive(Default)]
pub struct FileHasher(core::FileHasher);

#[wasm_bindgen]
impl FileHasher {
    /// Starts hashing.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds the next bytes of the file.
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    /// Returns the digest.
    pub fn finish(self) -> Vec<u8> {
        self.0.finish().to_vec()
    }
}

/// The decrypted metadata of one item.
#[wasm_bindgen]
pub struct ItemRecord(core::ItemRecord);

#[wasm_bindgen]
impl ItemRecord {
    /// Describes a folder.
    pub fn folder(parent: Option<Vec<u8>>, name: String, created_ms: f64) -> JsResult<Self> {
        let parent = parent.as_deref().map(id).transpose()?;
        let created_ms = length(created_ms)?;
        Ok(Self(core::ItemRecord { parent, name, created_ms, file: None }))
    }

    /// Describes a file.
    #[allow(clippy::too_many_arguments)]
    pub fn file(
        parent: Option<Vec<u8>>,
        name: String,
        created_ms: f64,
        context: &FileContext,
        mime: String,
        width: u32,
        height: u32,
        duration_ms: u32,
        has_thumbnail: bool,
        wrapped_key: Vec<u8>,
    ) -> JsResult<Self> {
        let mut record = Self::folder(parent, name, created_ms)?;
        record.0.file = Some(core::FileDetails {
            file_id: context.0.file_id,
            version: context.0.version,
            original_len: context.0.plan.original_len(),
            chunk_size: context.0.plan.chunk_size(),
            mime,
            width,
            height,
            duration_ms,
            has_thumbnail,
            wrapped_key,
        });
        Ok(record)
    }

    /// Parses a decrypted record.
    pub fn decode(bytes: &[u8]) -> JsResult<Self> {
        core::ItemRecord::decode(bytes).map(Self).map_err(fail)
    }

    /// Encodes and pads the record.
    pub fn encode(&self) -> JsResult<Vec<u8>> {
        self.0.encode().map_err(fail)
    }

    /// Containing folder.
    #[wasm_bindgen(getter)]
    pub fn parent(&self) -> Option<Vec<u8>> {
        self.0.parent.map(|parent| parent.to_vec())
    }

    /// Item name.
    #[wasm_bindgen(getter)]
    pub fn name(&self) -> String {
        self.0.name.clone()
    }

    /// Creation time in milliseconds.
    #[wasm_bindgen(getter, js_name = createdMs)]
    #[allow(clippy::cast_precision_loss)]
    pub fn created_ms(&self) -> f64 {
        self.0.created_ms as f64
    }

    /// Whether this is a file.
    #[wasm_bindgen(getter, js_name = isFile)]
    pub fn is_file(&self) -> bool {
        self.0.file.is_some()
    }

    /// File identity and layout, for files.
    #[wasm_bindgen(getter)]
    pub fn context(&self) -> JsResult<Option<FileContext>> {
        let Some(file) = &self.0.file else { return Ok(None) };
        let plan = core::ChunkPlan::new(file.original_len, file.chunk_size).map_err(fail)?;
        let context = core::FileContext::new(file.file_id, file.version, plan).map_err(fail)?;
        Ok(Some(FileContext(context)))
    }

    /// File identifier, for files.
    #[wasm_bindgen(getter, js_name = fileId)]
    pub fn file_id(&self) -> Option<Vec<u8>> {
        self.0.file.as_ref().map(|file| file.file_id.to_vec())
    }

    /// File version, for files.
    #[wasm_bindgen(getter)]
    pub fn version(&self) -> Option<u32> {
        self.0.file.as_ref().map(|file| file.version)
    }

    /// Media type, for files.
    #[wasm_bindgen(getter)]
    pub fn mime(&self) -> Option<String> {
        self.0.file.as_ref().map(|file| file.mime.clone())
    }

    /// Width, height and duration in milliseconds, for files.
    #[wasm_bindgen(getter)]
    pub fn dimensions(&self) -> Option<Vec<u32>> {
        self.0.file.as_ref().map(|file| vec![file.width, file.height, file.duration_ms])
    }

    /// Whether a thumbnail exists.
    #[wasm_bindgen(getter, js_name = hasThumbnail)]
    pub fn has_thumbnail(&self) -> bool {
        self.0.file.as_ref().is_some_and(|file| file.has_thumbnail)
    }

    /// The wrapped file key, for files.
    #[wasm_bindgen(getter, js_name = wrappedKey)]
    pub fn wrapped_key(&self) -> Option<Vec<u8>> {
        self.0.file.as_ref().map(|file| file.wrapped_key.clone())
    }
}
