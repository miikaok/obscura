use crate::envelope::{HEADER_LEN, OVERHEAD};
use crate::wire::{Reader, put_bytes16};
use crate::{ChunkPlan, Envelope, Error, Id, Kind, Result};

const SCHEMA: u16 = 1;
const WRAPPED_KEY_LEN: usize = OVERHEAD + 32;
const MAX_MIME_BYTES: usize = 127;
const FLAG_THUMBNAIL: u8 = 1;

/// Records are padded to a multiple of this size, which hides name lengths and
/// makes most files and folders indistinguishable to the storage.
pub const RECORD_BUCKET: usize = 512;
/// Longest item name, in UTF-8 bytes.
pub const MAX_NAME_BYTES: usize = 255;

/// Whether an item is a file or a folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ItemKind {
    /// A photo or video.
    File = 1,
    /// A folder.
    Folder = 2,
}

/// Everything about a stored file that the storage must not learn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileDetails {
    /// Identifier of the file's encrypted objects.
    pub file_id: Id,
    /// File version.
    pub version: u32,
    /// Length of the original.
    pub original_len: u64,
    /// Chunk size of this version.
    pub chunk_size: u32,
    /// Media type as reported at import.
    pub mime: String,
    /// Pixel width, or 0 when unknown.
    pub width: u32,
    /// Pixel height, or 0 when unknown.
    pub height: u32,
    /// Duration in milliseconds, or 0 for photos.
    pub duration_ms: u32,
    /// Whether a thumbnail object exists.
    pub has_thumbnail: bool,
    /// The file key, wrapped by the vault. A complete [`Kind::WrappedFileKey`]
    /// envelope, so decrypting a record still does not reveal the file key.
    pub wrapped_key: Vec<u8>,
}

/// The decrypted metadata of one file or folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ItemRecord {
    /// Containing folder, or `None` at the top level.
    pub parent: Option<Id>,
    /// Name shown to the user and used on export.
    pub name: String,
    /// Creation time in milliseconds since the Unix epoch.
    pub created_ms: u64,
    /// Present for files, absent for folders.
    pub file: Option<FileDetails>,
}

impl ItemRecord {
    /// Whether this is a file or a folder.
    #[must_use]
    pub const fn kind(&self) -> ItemKind {
        if self.file.is_some() { ItemKind::File } else { ItemKind::Folder }
    }

    /// Validates the record and encodes it, padded to a [`RECORD_BUCKET`].
    ///
    /// # Errors
    /// Fails when a field is outside the format limits.
    pub fn encode(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let mut body = SCHEMA.to_be_bytes().to_vec();
        body.push(self.kind() as u8);
        match &self.parent {
            Some(id) => {
                body.push(1);
                body.extend_from_slice(id);
            }
            None => body.push(0),
        }
        body.extend_from_slice(&self.created_ms.to_be_bytes());
        put_bytes16(&mut body, self.name.as_bytes(), "name")?;
        if let Some(file) = &self.file {
            body.extend_from_slice(&file.file_id);
            body.extend_from_slice(&file.version.to_be_bytes());
            body.extend_from_slice(&file.original_len.to_be_bytes());
            body.extend_from_slice(&file.chunk_size.to_be_bytes());
            put_bytes16(&mut body, file.mime.as_bytes(), "mime")?;
            body.extend_from_slice(&file.width.to_be_bytes());
            body.extend_from_slice(&file.height.to_be_bytes());
            body.extend_from_slice(&file.duration_ms.to_be_bytes());
            body.push(if file.has_thumbnail { FLAG_THUMBNAIL } else { 0 });
            put_bytes16(&mut body, &file.wrapped_key, "wrapped_key")?;
        }
        let mut out = Vec::with_capacity(RECORD_BUCKET);
        put_bytes16(&mut out, &body, "record")?;
        out.resize(out.len().next_multiple_of(RECORD_BUCKET), 0);
        Ok(out)
    }

    /// Parses a decrypted record.
    ///
    /// # Errors
    /// Fails on any deviation from the canonical encoding.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut outer = Reader::new(bytes);
        let body = outer.bytes16()?;
        let padded = body.len().saturating_add(2).next_multiple_of(RECORD_BUCKET);
        let padding = outer.take(padded.saturating_sub(body.len()).saturating_sub(2))?;
        if padding.iter().any(|byte| *byte != 0) {
            return Err(Error::InvalidField("padding"));
        }
        outer.finish()?;

        let mut reader = Reader::new(body);
        if reader.u16()? != SCHEMA {
            return Err(Error::UnsupportedVersion);
        }
        let kind = reader.u8()?;
        let parent = match reader.u8()? {
            0 => None,
            1 => Some(reader.array()?),
            _ => return Err(Error::InvalidField("parent")),
        };
        let created_ms = reader.u64()?;
        let name = text(reader.bytes16()?, "name")?;
        let file = match kind {
            1 => Some(FileDetails {
                file_id: reader.array()?,
                version: reader.u32()?,
                original_len: reader.u64()?,
                chunk_size: reader.u32()?,
                mime: text(reader.bytes16()?, "mime")?,
                width: reader.u32()?,
                height: reader.u32()?,
                duration_ms: reader.u32()?,
                has_thumbnail: match reader.u8()? {
                    0 => false,
                    FLAG_THUMBNAIL => true,
                    _ => return Err(Error::InvalidField("flags")),
                },
                wrapped_key: reader.bytes16()?.to_vec(),
            }),
            2 => None,
            _ => return Err(Error::InvalidField("item_kind")),
        };
        reader.finish()?;
        let record = Self { parent, name, created_ms, file };
        record.validate()?;
        Ok(record)
    }

    fn validate(&self) -> Result<()> {
        if self.name.is_empty() || self.name.chars().any(char::is_control) {
            return Err(Error::InvalidField("name"));
        }
        if self.name.len() > MAX_NAME_BYTES {
            return Err(Error::LimitExceeded("name"));
        }
        let Some(file) = &self.file else { return Ok(()) };
        ChunkPlan::new(file.original_len, file.chunk_size)?;
        if file.version == 0 {
            return Err(Error::InvalidField("version"));
        }
        if file.mime.len() > MAX_MIME_BYTES
            || !file.mime.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err(Error::InvalidField("mime"));
        }
        if file.wrapped_key.len() != WRAPPED_KEY_LEN {
            return Err(Error::InvalidField("wrapped_key"));
        }
        Envelope::parse(&file.wrapped_key, Kind::WrappedFileKey)?;
        Ok(())
    }
}

fn text(bytes: &[u8], field: &'static str) -> Result<String> {
    core::str::from_utf8(bytes).map(str::to_owned).map_err(|_| Error::InvalidField(field))
}

const _: () = assert!(WRAPPED_KEY_LEN == HEADER_LEN + 32 + 16);
