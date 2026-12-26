import {
  beginEnrollment,
  beginSession,
  finishEnrollment,
  finishSession,
  unlock,
  vaultStatus,
} from './accounts'
import type { Env } from './env'
import { empty, errorResponse, HttpError, notFound, readJson } from './http'
import { closeSession, requireSession } from './session'
import {
  cancelUpload,
  cleanUp,
  confirmedParts,
  createUpload,
  deleteFile,
  getPart,
  listRecords,
  listUploads,
  publish,
  putPart,
} from './storage'

/** Browsers always send these; a cross-site page can never reach the API. */
function requireSameOrigin(request: Request, url: URL): void {
  const site = request.headers.get('sec-fetch-site')
  const origin = request.headers.get('origin')
  if ((site && site !== 'same-origin') || (origin && origin !== url.origin)) {
    throw new HttpError(403, 'unauthorized')
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  requireSameOrigin(request, url)
  const [, , resource, id, action, part] = url.pathname.split('/')
  const target = [request.method, resource, id && ':id', action, part && ':part']
    .filter(Boolean)
    .join(' ')

  // Public: account authentication and enrollment.
  switch (`${request.method} ${url.pathname}`) {
    case 'POST /api/enroll/begin':
      return beginEnrollment(request, env, await readJson(request))
    case 'POST /api/enroll/finish':
      return finishEnrollment(request, env, await readJson(request))
    case 'POST /api/session/begin':
      return beginSession(env, await readJson(request))
    case 'POST /api/session/finish':
      return finishSession(request, env, await readJson(request))
    case 'POST /api/unlock':
      return unlock(request, env, await readJson(request))
    case 'GET /api/vault':
      return vaultStatus(request, env)
    case 'DELETE /api/session':
      await closeSession(env, await requireSession(request, env, 1))
      return empty()
  }

  // Everything else needs the passkey *and* the PIN.
  const session = await requireSession(request, env, 2)
  switch (target) {
    case 'GET records':
      return listRecords(env, session, url)
    case 'GET uploads':
      return listUploads(env, session)
    case 'POST uploads':
      return createUpload(env, session, await readJson(request))
    case 'GET uploads :id parts':
      return confirmedParts(env, session, id as string, url)
    case 'PUT uploads :id parts :part':
      return putPart(request, env, session, id as string, part as string)
    case 'POST uploads :id publish':
      return publish(env, session, id as string, await readJson(request))
    case 'GET files :id parts :part':
      return getPart(env, session, id as string, part as string)
    case 'DELETE uploads :id':
      return cancelUpload(env, session, id as string)
    case 'POST files :id delete':
      return deleteFile(env, session, id as string, await readJson(request))
  }
  throw notFound()
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env)
    } catch (error) {
      return errorResponse(error)
    }
  },
  async scheduled(_controller, env) {
    await cleanUp(env)
  },
} satisfies ExportedHandler<Env>
