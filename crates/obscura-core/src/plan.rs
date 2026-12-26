use crate::{Error, Result};

const MIB: u32 = 1024 * 1024;

/// Chunk size used for new files unless a benchmark says otherwise.
pub const DEFAULT_CHUNK_SIZE: u32 = 4 * MIB;
/// Smallest chunk size the format allows.
pub const MIN_CHUNK_SIZE: u32 = 64 * 1024;
/// Largest chunk size the format allows. Bounds memory use in every reader.
pub const MAX_CHUNK_SIZE: u32 = 16 * MIB;
/// Largest number of chunks in one file (256 GiB at the default size).
pub const MAX_CHUNK_COUNT: u32 = 65_536;

const MIN_PADDED_LEN: u32 = 4096;

/// How one original file divides into chunks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkPlan {
    original_len: u64,
    chunk_size: u32,
    chunk_count: u32,
}

/// The bytes of the original file covered by one chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkSpan {
    /// Offset in the original file.
    pub offset: u64,
    /// Number of original bytes. Only the last chunk may be short.
    pub len: u32,
}

/// The part of one decrypted chunk that a byte range needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RangeSlice {
    /// Chunk to fetch and authenticate.
    pub index: u32,
    /// Bytes to skip at the start of the decrypted chunk.
    pub skip: u32,
    /// Bytes to use after the skipped ones.
    pub take: u32,
}

impl ChunkPlan {
    /// Plans the chunks of a file.
    ///
    /// # Errors
    /// Fails for empty files, for chunk sizes that are not a power of two within
    /// the format limits, and for files that would need too many chunks.
    pub fn new(original_len: u64, chunk_size: u32) -> Result<Self> {
        if !chunk_size.is_power_of_two() || !(MIN_CHUNK_SIZE..=MAX_CHUNK_SIZE).contains(&chunk_size)
        {
            return Err(Error::InvalidField("chunk_size"));
        }
        if original_len == 0 {
            return Err(Error::InvalidField("original_len"));
        }
        let chunk_count = u32::try_from(original_len.div_ceil(u64::from(chunk_size)))
            .map_err(|_| Error::LimitExceeded("chunk_count"))?;
        if chunk_count > MAX_CHUNK_COUNT {
            return Err(Error::LimitExceeded("chunk_count"));
        }
        Ok(Self { original_len, chunk_size, chunk_count })
    }

    /// Length of the original file in bytes.
    #[must_use]
    pub const fn original_len(&self) -> u64 {
        self.original_len
    }

    /// Nominal chunk size.
    #[must_use]
    pub const fn chunk_size(&self) -> u32 {
        self.chunk_size
    }

    /// Number of chunks.
    #[must_use]
    pub const fn chunk_count(&self) -> u32 {
        self.chunk_count
    }

    /// Locates a chunk in the original file.
    ///
    /// # Errors
    /// Fails when `index` is not a chunk of this file.
    pub fn span(&self, index: u32) -> Result<ChunkSpan> {
        if index >= self.chunk_count {
            return Err(Error::OutOfRange);
        }
        let size = u64::from(self.chunk_size);
        let offset = u64::from(index).checked_mul(size).ok_or(Error::OutOfRange)?;
        let left = self.original_len.checked_sub(offset).ok_or(Error::OutOfRange)?;
        let len = u32::try_from(left.min(size)).map_err(|_| Error::OutOfRange)?;
        Ok(ChunkSpan { offset, len })
    }

    /// Maps the half-open byte range `start..end` to the chunks that cover it,
    /// in playback order. Nothing outside those chunks has to be fetched.
    ///
    /// # Errors
    /// Fails when the range is empty or reaches past the end of the file.
    pub fn map_range(
        &self,
        start: u64,
        end: u64,
    ) -> Result<impl ExactSizeIterator<Item = RangeSlice> + use<>> {
        if start >= end || end > self.original_len {
            return Err(Error::OutOfRange);
        }
        let first = self.locate(start)?;
        let last = self.locate(end.saturating_sub(1))?;
        let slices = (first.0..=last.0)
            .map(|index| {
                let skip = if index == first.0 { first.1 } else { 0 };
                let stop = if index == last.0 {
                    last.1.checked_add(1).ok_or(Error::OutOfRange)?
                } else {
                    self.chunk_size
                };
                let take = stop.checked_sub(skip).ok_or(Error::OutOfRange)?;
                Ok(RangeSlice { index, skip, take })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(slices.into_iter())
    }

    fn locate(&self, offset: u64) -> Result<(u32, u32)> {
        let size = u64::from(self.chunk_size);
        let index = offset.checked_div(size).ok_or(Error::OutOfRange)?;
        let within = offset.checked_rem(size).ok_or(Error::OutOfRange)?;
        Ok((
            u32::try_from(index).map_err(|_| Error::OutOfRange)?,
            u32::try_from(within).map_err(|_| Error::OutOfRange)?,
        ))
    }
}

/// Length a chunk payload is zero-padded to before encryption.
///
/// Uses the published Padmé scheme (Nikitin et al., PETS 2019), which rounds a
/// length so that only its magnitude and a few leading bits stay visible, at a
/// cost of at most about 12%. Never pads beyond the chunk size.
#[must_use]
pub fn padded_len(payload_len: u32, chunk_size: u32) -> u32 {
    if payload_len >= chunk_size {
        return payload_len;
    }
    let len = payload_len.max(MIN_PADDED_LEN);
    let exponent = len.ilog2();
    let mantissa_bits = exponent.checked_ilog2().unwrap_or(0).saturating_add(1);
    let low_bits = exponent.saturating_sub(mantissa_bits);
    let mask = 1u32.checked_shl(low_bits).unwrap_or(1).saturating_sub(1);
    (len.saturating_add(mask) & !mask).min(chunk_size)
}
