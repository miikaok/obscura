// WebAuthn only exists on the page, so the PRF output has to pass through here.
// It is handed straight to the worker by transfer, which empties this copy.
import { type Bytes, randomBytes } from './bytes'
import type { PasskeyOffer, UnlockOffer } from './engine'
import { ObscuraError } from './errors'

const TIMEOUT_MS = 120_000
const ES256 = -7
/** "Backup eligible" in the flags of the authenticator data. */
const MAY_SYNC = 0x08
const FLAGS_OFFSET = 32

const prfExtension = (salt: Bytes): AuthenticationExtensionsClientInputs => ({
  prf: { eval: { first: salt } },
})

function prfOutput(credential: PublicKeyCredential): Bytes | undefined {
  const first = credential.getClientExtensionResults().prf?.results?.first
  if (!first) return undefined
  const bytes = ArrayBuffer.isView(first)
    ? new Uint8Array(first.buffer as ArrayBuffer, first.byteOffset, first.byteLength)
    : new Uint8Array(first)
  return bytes.length === 32 ? bytes : undefined
}

function translate(error: unknown): ObscuraError {
  if (error instanceof ObscuraError) return error
  const name = error instanceof DOMException ? error.name : undefined
  const code =
    name === 'NotAllowedError' || name === 'AbortError'
      ? 'passkey_cancelled'
      : 'passkey_unsupported'
  return new ObscuraError(code, undefined, name)
}

export async function passkeySupported(): Promise<boolean> {
  try {
    return (
      window.isSecureContext &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
    )
  } catch {
    return false
  }
}

export interface NewPasskey {
  credentialId: Bytes
  /** Whether it may sync to other devices of its owner. */
  syncable: boolean
  /** Missing when the browser only evaluates the PRF during sign-in. */
  prf: Bytes | undefined
}

export async function createPasskey(offer: PasskeyOffer): Promise<NewPasskey> {
  try {
    const credential = (await navigator.credentials.create({
      publicKey: {
        // Nobody checks a signature: the passkey counts because of its secret.
        challenge: randomBytes(32),
        rp: { name: 'Obscura', id: location.hostname },
        user: { id: randomBytes(16), name: 'Obscura vault', displayName: 'Obscura vault' },
        pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'required',
          requireResidentKey: true,
          userVerification: 'required',
        },
        attestation: 'none',
        extensions: prfExtension(offer.prfSalt),
        timeout: TIMEOUT_MS,
      },
    })) as PublicKeyCredential | null
    if (!credential) throw new ObscuraError('passkey_cancelled')
    const response = credential.response as AuthenticatorAttestationResponse
    const flags = new Uint8Array(response.getAuthenticatorData?.() ?? [])[FLAGS_OFFSET]
    return {
      credentialId: new Uint8Array(credential.rawId),
      syncable: flags === undefined || (flags & MAY_SYNC) !== 0,
      prf: prfOutput(credential),
    }
  } catch (error) {
    throw translate(error)
  }
}

/** Asks for Face ID and returns the secret that only this passkey can compute. */
export async function usePasskey(offer: UnlockOffer): Promise<Bytes> {
  try {
    const credential = (await navigator.credentials.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId: location.hostname,
        allowCredentials: [
          { type: 'public-key', id: offer.credentialId, transports: ['internal'] },
        ],
        userVerification: 'required',
        extensions: prfExtension(offer.prfSalt),
        timeout: TIMEOUT_MS,
      },
    })) as PublicKeyCredential | null
    if (!credential) throw new ObscuraError('passkey_cancelled')
    const prf = prfOutput(credential)
    if (!prf) throw new ObscuraError('passkey_unsupported', undefined, 'prf')
    return prf
  } catch (error) {
    throw translate(error)
  }
}
