// Ties a build to the bucket it may talk to. The address is not in the source
// code: the deployment passes it in, and the test server adds its own.

export interface StoragePlace {
  /** Address of the bucket, without a slash at the end. */
  url: string
  region: string
  /** The app stops importing there. Null for no limit. */
  capBytes: number | null
}

export function placeFromEnvironment(env: NodeJS.ProcessEnv): StoragePlace | undefined {
  const { STORAGE_URL: url, STORAGE_REGION: region = '', STORAGE_CAP_BYTES: cap } = env
  if (!url) return undefined
  return { url: url.replace(/\/+$/, ''), region, capBytes: cap ? Number(cap) : null }
}

/**
 * Adds the bucket to the only addresses that the page may contact. Not the whole
 * origin, because at many providers that belongs to other customers as well.
 */
export function allowStorage(headers: string, { url }: StoragePlace): string {
  const before = "connect-src 'self';"
  if (headers.split(before).length !== 2) throw new Error('The policy has no connect-src rule')
  const { origin, pathname } = new URL(url)
  const bucket = pathname === '/' ? origin : `${origin}${pathname} ${origin}${pathname}/`
  return headers.replace(before, `connect-src 'self' ${bucket};`)
}
