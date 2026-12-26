// A software passkey for tests: ES256, attestation "none", PRF extension, user
// verification always succeeds. Self-contained, because the same function is
// serialized into the browser, where it replaces navigator.credentials.

export interface SoftAuthenticator {
  create(options: PublicKeyCredentialCreationOptions, origin: string): Promise<SoftCredential>
  get(options: PublicKeyCredentialRequestOptions, origin: string): Promise<SoftCredential>
  /** Private state, so tests can carry a passkey to another page or device. */
  dump(): Promise<string>
  load(state: string): Promise<void>
  /** Makes the next ceremony fail, as when Face ID is cancelled. */
  failNext(): void
}

export interface SoftCredential {
  id: string
  rawId: ArrayBuffer
  type: 'public-key'
  response: {
    clientDataJSON: ArrayBuffer
    attestationObject?: ArrayBuffer
    authenticatorData?: ArrayBuffer
    signature?: ArrayBuffer
    userHandle?: ArrayBuffer | null
  }
  getClientExtensionResults(): AuthenticationExtensionsClientOutputs
}

export function createSoftAuthenticator(
  settings: { syncable?: boolean; prfOnCreate?: boolean } = {},
) {
  const subtle = crypto.subtle
  const keys = new Map<string, { key: CryptoKey; prf: Uint8Array<ArrayBuffer>; rpId: string }>()
  let fail = false

  const bytes = (source: BufferSource): Uint8Array<ArrayBuffer> =>
    source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(source.buffer as ArrayBuffer, source.byteOffset, source.byteLength)
  const b64 = (source: BufferSource) =>
    btoa(String.fromCharCode(...bytes(source)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')
  const unb64 = (text: string) =>
    Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
  const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.length
    }
    return out
  }
  const utf8 = (text: string) => new TextEncoder().encode(text)
  const sha256 = async (data: BufferSource) => new Uint8Array(await subtle.digest('SHA-256', data))

  const cborHead = (major: number, value: number) =>
    value < 24
      ? Uint8Array.of((major << 5) | value)
      : value < 256
        ? Uint8Array.of((major << 5) | 24, value)
        : Uint8Array.of((major << 5) | 25, value >> 8, value & 255)
  const cborText = (text: string) => concat(cborHead(3, text.length), utf8(text))
  const cborBytes = (data: Uint8Array) => concat(cborHead(2, data.length), data)

  const authenticatorData = async (rpId: string, attested?: Uint8Array) => {
    // UP | UV, plus BE | BS for a passkey that syncs, plus AT when registering.
    const flags = 0x05 | (settings.syncable === false ? 0 : 0x18) | (attested ? 0x40 : 0)
    return concat(
      await sha256(utf8(rpId)),
      Uint8Array.of(flags, 0, 0, 0, 0),
      attested ?? new Uint8Array(),
    )
  }
  const prfResult = async (secret: Uint8Array<ArrayBuffer>, salt: BufferSource) => {
    const input = await sha256(concat(utf8('WebAuthn PRF'), Uint8Array.of(0), bytes(salt)))
    const key = await subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ])
    return subtle.sign('HMAC', key, input)
  }
  const derSignature = (raw: Uint8Array) => {
    const integer = (part: Uint8Array) => {
      let start = 0
      while (start < part.length - 1 && part[start] === 0) start++
      const trimmed = part.slice(start)
      const body = (trimmed[0] as number) & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed
      return concat(Uint8Array.of(2, body.length), body)
    }
    const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)))
    return concat(Uint8Array.of(0x30, body.length), body)
  }
  const checkFailure = () => {
    if (!fail) return
    fail = false
    throw new DOMException('The operation was cancelled.', 'NotAllowedError')
  }

  const authenticator: SoftAuthenticator = {
    async create(options, origin) {
      checkFailure()
      const rpId = options.rp.id ?? new URL(origin).hostname
      const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'sign',
        'verify',
      ])
      const point = new Uint8Array(await subtle.exportKey('raw', pair.publicKey))
      const id = crypto.getRandomValues(new Uint8Array(20))
      const prf = crypto.getRandomValues(new Uint8Array(32))
      keys.set(b64(id), { key: pair.privateKey, prf, rpId })
      const cose = concat(
        Uint8Array.of(0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21),
        cborBytes(point.slice(1, 33)),
        Uint8Array.of(0x22),
        cborBytes(point.slice(33)),
      )
      const attested = concat(new Uint8Array(16), Uint8Array.of(0, id.length), id, cose)
      const attestationObject = concat(
        Uint8Array.of(0xa3),
        cborText('fmt'),
        cborText('none'),
        cborText('attStmt'),
        Uint8Array.of(0xa0),
        cborText('authData'),
        cborBytes(await authenticatorData(rpId, attested)),
      )
      const clientDataJSON = utf8(
        JSON.stringify({ type: 'webauthn.create', challenge: b64(options.challenge), origin }),
      )
      const salt = options.extensions?.prf?.eval?.first
      const results =
        salt && settings.prfOnCreate ? { first: await prfResult(prf, salt) } : undefined
      return {
        id: b64(id),
        rawId: id.buffer,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.buffer,
          attestationObject: attestationObject.buffer,
        },
        getClientExtensionResults: () => ({
          prf: { enabled: true, ...(results ? { results } : {}) },
        }),
      }
    },
    async get(options, origin) {
      checkFailure()
      const allowed = (options.allowCredentials ?? []).map((credential) => b64(credential.id))
      const id = allowed.find((candidate) => keys.has(candidate))
      const entry = id && keys.get(id)
      if (!id || !entry) throw new DOMException('No matching passkey.', 'NotAllowedError')
      const data = await authenticatorData(entry.rpId)
      const clientDataJSON = utf8(
        JSON.stringify({ type: 'webauthn.get', challenge: b64(options.challenge), origin }),
      )
      const signature = await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        entry.key,
        concat(data, await sha256(clientDataJSON)),
      )
      const salt = options.extensions?.prf?.eval?.first
      const results = salt ? { first: await prfResult(entry.prf, salt) } : undefined
      return {
        id,
        rawId: unb64(id).buffer,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.buffer,
          authenticatorData: data.buffer,
          signature: derSignature(new Uint8Array(signature)).buffer,
          userHandle: null,
        },
        getClientExtensionResults: () => (results ? { prf: { results } } : {}),
      }
    },
    async dump() {
      const entries = await Promise.all(
        [...keys].map(async ([id, { key, prf, rpId }]) => ({
          id,
          key: await subtle.exportKey('jwk', key),
          prf: b64(prf),
          rpId,
        })),
      )
      return JSON.stringify(entries)
    },
    async load(state) {
      for (const { id, key, prf, rpId } of JSON.parse(state)) {
        const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
        keys.set(id, {
          key: await subtle.importKey('jwk', key, algorithm, true, ['sign']),
          prf: unb64(prf),
          rpId,
        })
      }
    },
    failNext() {
      fail = true
    },
  }
  return authenticator
}
