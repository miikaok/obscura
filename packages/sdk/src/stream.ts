// Messages between the vault worker and the service worker, one port per request.

export interface StreamHead {
  type: 'head'
  status: 200 | 206 | 416
  size: number
  start: number
  end: number
  mime: string
  /** Set for exports, which the browser saves instead of displaying. */
  downloadName?: string
}
export type StreamReply =
  StreamHead | { type: 'data'; bytes: ArrayBuffer } | { type: 'end' } | { type: 'error' }
export type StreamRequest = 'pull' | 'cancel'
