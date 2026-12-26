//! A complete software implementation of the format on RustCrypto primitives.
//! It exists only for tests: it is an implementation independent of Web Crypto,
//! so vectors that both sides agree on pin the format down.
#![allow(dead_code, missing_docs, clippy::unwrap_used, clippy::indexing_slicing)]

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use obscura_core::*;
use sha2::{Digest, Sha256};

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub fn hkdf32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let mut out = [0; 32];
    Hkdf::<Sha256>::new(Some(salt), ikm).expand(info, &mut out).unwrap();
    out
}

pub fn hmac256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as hmac::KeyInit>::new_from_slice(key).unwrap();
    mac.update(message);
    mac.finalize().into_bytes().into()
}

pub fn gcm_seal(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], msg: &[u8]) -> Vec<u8> {
    let nonce = Nonce::try_from(nonce.as_slice()).unwrap();
    Aes256Gcm::new_from_slice(key).unwrap().encrypt(&nonce, Payload { msg, aad }).unwrap()
}

pub fn gcm_open(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], msg: &[u8]) -> Option<Vec<u8>> {
    let nonce = Nonce::try_from(nonce.as_slice()).unwrap();
    Aes256Gcm::new_from_slice(key).unwrap().decrypt(&nonce, Payload { msg, aad }).ok()
}

pub struct FileKeys {
    pub chunk: [u8; 32],
    pub manifest: [u8; 32],
    pub thumbnail: [u8; 32],
    pub nonce: [u8; 32],
}

impl FileKeys {
    pub fn derive(file_key: &[u8; 32], context: &FileContext) -> Self {
        let derive =
            |label: KeyLabel| hkdf32(file_key, &context.key_salt(), label.as_str().as_bytes());
        Self {
            chunk: derive(KeyLabel::FileChunk),
            manifest: derive(KeyLabel::FileManifest),
            thumbnail: derive(KeyLabel::FileThumbnail),
            nonce: derive(KeyLabel::FileNonce),
        }
    }

    pub fn seal(&self, ctx: &FileContext, kind: Kind, index: u32, frame: &[u8]) -> Vec<u8> {
        let (key, aad) = match kind {
            Kind::Chunk => (&self.chunk, ctx.chunk_aad(index).unwrap()),
            Kind::Manifest => (&self.manifest, ctx.manifest_aad()),
            Kind::Thumbnail => (&self.thumbnail, ctx.thumbnail_aad()),
            _ => unreachable!(),
        };
        let input = ctx.nonce_input(kind, index, &sha256(frame)).unwrap();
        let nonce: [u8; 12] = hmac256(&self.nonce, &input)[..12].try_into().unwrap();
        let mut object = Envelope::new(kind, nonce).header().to_vec();
        object.extend(gcm_seal(key, &nonce, &aad, frame));
        object
    }

    pub fn open_chunk(&self, ctx: &FileContext, index: u32, object: &[u8]) -> Option<Vec<u8>> {
        let envelope = Envelope::parse(object, Kind::Chunk).ok()?;
        let aad = ctx.chunk_aad(index).ok()?;
        gcm_open(&self.chunk, &envelope.nonce, &aad, &object[HEADER_LEN..])
    }
}

/// Deterministic, incompressible-looking test content.
pub fn sample(len: usize, seed: u8) -> Vec<u8> {
    let mut out = Vec::with_capacity(len + 32);
    let mut block = sha256(&[seed]);
    while out.len() < len {
        out.extend_from_slice(&block);
        block = sha256(&block);
    }
    out.truncate(len);
    out
}

pub struct Sealed {
    pub context: FileContext,
    pub keys: FileKeys,
    pub manifest: Manifest,
    pub objects: Vec<Vec<u8>>,
}

/// Imports `data` the way a client does, without compression.
pub fn import(data: &[u8], file_id: Id, file_key: &[u8; 32], chunk_size: u32) -> Sealed {
    let plan = ChunkPlan::new(data.len() as u64, chunk_size).unwrap();
    let context = FileContext::new(file_id, 1, plan).unwrap();
    let keys = FileKeys::derive(file_key, &context);
    let mut importer = Importer::new(context).unwrap();
    let mut objects = Vec::new();
    for (index, original) in (0u32..).zip(data.chunks(chunk_size as usize)) {
        importer.absorb(index, original).unwrap();
        let mut frame = original.to_vec();
        frame.resize(padded_len(original.len() as u32, chunk_size) as usize, 0);
        let object = keys.seal(&context, Kind::Chunk, index, &frame);
        let entry = ChunkEntry {
            codec: Codec::Raw,
            payload_len: original.len() as u32,
            checksum: sha256(&object),
        };
        importer.record_sealed(index, entry).unwrap();
        objects.push(object);
    }
    Sealed { context, keys, manifest: importer.finish().unwrap(), objects }
}
