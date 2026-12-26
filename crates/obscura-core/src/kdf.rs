use argon2::{Algorithm, Argon2, Params, Version};
use zeroize::Zeroizing;

use crate::{Error, Result};

/// Argon2id cost parameters, stored with each enrollment so they can be raised.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KdfParams {
    /// Memory in KiB.
    pub memory_kib: u32,
    /// Number of passes.
    pub passes: u32,
    /// Degree of parallelism.
    pub lanes: u32,
}

impl KdfParams {
    /// RFC 9106 memory-constrained cost (64 MiB, 3 passes) on a single lane,
    /// because a browser worker has a single thread.
    pub const DEFAULT: Self = Self { memory_kib: 64 * 1024, passes: 3, lanes: 1 };

    const MIN_MEMORY_KIB: u32 = 19 * 1024;
    const MAX_MEMORY_KIB: u32 = 256 * 1024;
    const MAX_PASSES: u32 = 16;

    fn validate(self) -> Result<Params> {
        let memory_ok = (Self::MIN_MEMORY_KIB..=Self::MAX_MEMORY_KIB).contains(&self.memory_kib);
        let passes_ok = (2..=Self::MAX_PASSES).contains(&self.passes);
        if !memory_ok || !passes_ok || !(1..=4).contains(&self.lanes) {
            return Err(Error::InvalidKdfParameters);
        }
        Params::new(self.memory_kib, self.passes, self.lanes, Some(32))
            .map_err(|_| Error::InvalidKdfParameters)
    }
}

/// Stretches a PIN with Argon2id (version 1.3) into 32 bytes.
///
/// The result alone never protects anything: callers must combine it with the
/// enrolled device secrets, because a short PIN can be guessed offline.
///
/// # Errors
/// Fails when the parameters are outside the allowed range, the salt is not
/// 32 bytes, or the PIN is empty.
pub fn derive_pin_key(pin: &[u8], salt: &[u8], params: KdfParams) -> Result<Zeroizing<[u8; 32]>> {
    if pin.is_empty() {
        return Err(Error::InvalidField("pin"));
    }
    if salt.len() != 32 {
        return Err(Error::InvalidField("salt"));
    }
    let mut out = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params.validate()?)
        .hash_password_into(pin, salt, out.as_mut_slice())
        .map_err(|_| Error::InvalidKdfParameters)?;
    Ok(out)
}
