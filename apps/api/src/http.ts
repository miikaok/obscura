import type { ApiErrorBody, ApiErrorCode, AttemptState } from '@obscura/sdk/protocol'

const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    readonly attempts?: AttemptState,
  ) {
    super(code)
  }
}

export const badRequest = () => new HttpError(400, 'bad_request')
export const notFound = () => new HttpError(404, 'not_found')

export function json(body: object, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS })
}

export function empty(): Response {
  return new Response(null, { status: 204, headers: HEADERS })
}

export function binary(body: ReadableStream, size: number): Response {
  return new Response(body, {
    headers: {
      ...HEADERS,
      'content-type': 'application/octet-stream',
      'content-length': `${size}`,
    },
  })
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    const body: ApiErrorBody = { error: error.code }
    if (error.attempts) body.attempts = error.attempts
    return json(body, error.status)
  }
  // Only the error class is logged: messages could contain request data.
  console.error('unhandled', error instanceof Error ? error.name : typeof error)
  return json({ error: 'internal' } satisfies ApiErrorBody, 500)
}

/** Reads a small JSON object, refusing anything larger than `limit` bytes. */
export async function readJson(request: Request, limit = 64 * 1024): Promise<Input> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (!(declared <= limit)) throw new HttpError(413, 'too_large')
  try {
    return new Input(await request.json())
  } catch (error) {
    throw error instanceof HttpError ? error : badRequest()
  }
}

const BASE64URL = /^[A-Za-z0-9_-]+$/
const ID = /^[A-Za-z0-9_-]{21}[AQgw]$/

export function isId(value: string | undefined): value is string {
  return value !== undefined && ID.test(value)
}

/** Typed, validating access to an untrusted JSON object. */
export class Input {
  readonly #data: Record<string, unknown>

  constructor(data: unknown) {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw badRequest()
    this.#data = data as Record<string, unknown>
  }

  has(key: string): boolean {
    return this.#data[key] !== undefined
  }

  object(key: string): Input {
    return new Input(this.#data[key])
  }

  string(key: string, maxLength: number): string {
    const value = this.#data[key]
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
      throw badRequest()
    }
    return value
  }

  /** A 128-bit identifier in canonical base64url. */
  id(key: string): string {
    const value = this.string(key, 22)
    if (!isId(value)) throw badRequest()
    return value
  }

  /** Base64url data of at most `maxBytes`, or of exactly `exact` bytes. */
  base64(key: string, maxBytes: number, exact = false): string {
    const value = this.string(key, Math.ceil((maxBytes * 4) / 3))
    if (!BASE64URL.test(value)) throw badRequest()
    if (exact && Math.floor((value.length * 3) / 4) !== maxBytes) throw badRequest()
    return value
  }

  integer(key: string, min: number, max: number): number {
    const value = this.#data[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw badRequest()
    }
    return value
  }

  boolean(key: string): boolean {
    return this.#data[key] === true
  }
}
