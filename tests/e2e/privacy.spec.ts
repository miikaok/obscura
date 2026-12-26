// Looks for anything readable outside the running app.
import {
  chooseFiles,
  createVault,
  expect,
  fixture,
  PIN,
  STORAGE_KEY,
  settled,
  test,
  tiles,
  unlock,
} from './vault'

test('nothing readable is sent or stored', async ({ page, context, network }) => {
  const elsewhere: string[] = []
  context.on('request', (request) => {
    const known = [network.url, network.storage.url].some((url) => request.url().startsWith(url))
    if (!/^(blob:|data:)/.test(request.url()) && !known) {
      elsewhere.push(request.url())
    }
  })
  const phrase = await createVault(page)
  await chooseFiles(page, fixture('sea'))
  await tiles(page).click()
  await expect(page.getByRole('img', { name: 'sea.jpg' })).toBeVisible()
  await page.goBack()
  await settled(page)

  const words = phrase.split(' ')
  const secrets = ['sea.jpg', 'image/jpeg', PIN, words.slice(0, 3).join(' '), 'JFIF', 'Exif']
  secrets.push(STORAGE_KEY.secret)
  expect(elsewhere, 'third parties').toEqual([])
  for (const { method, path, headers, body } of network.exchanges) {
    const sent = [path, JSON.stringify(headers), body.toString('latin1')].join('\n')
    for (const secret of secrets) {
      // Six digits may occur by chance inside a random token, but not alone.
      const found =
        secret === PIN
          ? new RegExp(`(?<![\\w-])${PIN}(?![\\w-])`).test(sent)
          : sent.includes(secret)
      expect(found, `${secret} in ${method} ${path}`).toBe(false)
    }
    // Only listings have a query, and nothing in it but names of objects.
    expect(path).not.toMatch(/[?&](?!(list-type|prefix|continuation-token)=)/)
    expect(headers.cookie, path).toBeUndefined()
  }
  const storage = network.exchanges.filter(({ to }) => to === 'storage')
  expect(storage.length).toBeGreaterThan(8)
  // Kept out of the browser's cache, whatever the provider answers.
  for (const { path, headers } of storage) {
    expect(headers['cache-control'], path).toBe('no-cache')
    expect(headers.referer, path).toBeUndefined()
  }

  const stored = await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('obscura')
      open.onsuccess = () => resolve(open.result)
    })
    const names = (await indexedDB.databases()).map(({ name }) => name)
    const enrollment = await new Promise<Record<string, unknown>>((resolve) => {
      const get = database.transaction('enrollment').objectStore('enrollment').get('current')
      get.onsuccess = () => resolve(get.result)
    })
    const key = enrollment.deviceKey as CryptoKey
    const cached: string[] = []
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) {
        cached.push(new URL(request.url).pathname)
      }
    }
    return {
      names,
      fields: Object.keys(enrollment).sort(),
      extractable: key.extractable,
      exported: await crypto.subtle.exportKey('raw', key).then(
        () => true,
        () => false,
      ),
      cached,
      local: { ...localStorage },
      session: { ...sessionStorage },
      cookies: document.cookie,
      history: JSON.stringify(history.state),
      address: location.href,
    }
  })
  expect(stored).toMatchObject({
    // The outbox leaves with its last import.
    names: ['obscura'],
    extractable: false,
    exported: false,
    local: {},
    session: {},
    cookies: '',
    history: '{"depth":0}',
  })
  expect(new URL(stored.address).pathname).toBe('/')
  expect(stored.cached.filter((path) => /^\/(_media|synthetic|storage)/.test(path))).toEqual([])
  expect(stored.cached).toContain('/')
})

test('the locked app opens without a network', async ({ page, network }) => {
  await createVault(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  network.setOnline(false)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  network.setOnline(true)
  await unlock(page)
})

test('the storage refuses strangers, and media links die with the lock', async ({
  page,
  request,
  network,
}) => {
  await createVault(page)
  await chooseFiles(page, fixture('sea'))
  await expect(tiles(page)).toHaveCount(1)
  await settled(page)
  await tiles(page).click()
  await page.getByRole('button', { name: 'Save original' }).click()
  await expect(page.getByText('Identical to the file you imported.')).toBeVisible()
  const paths = network.exchanges
    .filter(({ method, path }) => method === 'GET' && path.includes('/files/'))
    .map(({ path }) => path)
  expect(paths.length).toBeGreaterThan(1)
  for (const path of [...paths, '/vault', '?list-type=2']) {
    expect((await request.get(network.storage.url + path)).status(), path).toBe(403)
  }
  // Another website may not use the storage from a visitor's browser either.
  const preflight = await request.fetch(`${network.storage.url}/vault`, {
    method: 'OPTIONS',
    headers: { origin: 'https://elsewhere.example', 'access-control-request-method': 'GET' },
  })
  expect(preflight.status()).toBe(403)
  const stale = await page.evaluate(() =>
    fetch(`/_media/${'A'.repeat(22)}`).then((response) => response.status),
  )
  expect(stale).toBe(410)
})
