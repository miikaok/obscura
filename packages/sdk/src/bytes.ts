export type Bytes = Uint8Array<ArrayBuffer>

const encoder = new TextEncoder()
export const utf8 = (text: string): Bytes => encoder.encode(text)

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function toBase64Url(source: ArrayBuffer | Uint8Array): string {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

export function fromBase64Url(text: string): Bytes {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const sha256 = async (data: BufferSource): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data))

export const randomBytes = (length: number): Bytes => crypto.getRandomValues(new Uint8Array(length))

/**
 * Overwrites a buffer. JavaScript engines may have copied it elsewhere, so this
 * shortens the lifetime of secrets but cannot guarantee erasure.
 */
export function wipe(...buffers: (Uint8Array | ArrayBuffer | undefined)[]): void {
  for (const buffer of buffers) {
    if (buffer instanceof Uint8Array) buffer.fill(0)
    else if (buffer) new Uint8Array(buffer).fill(0)
  }
}
