// Looks for anything readable outside the running app.
import {
  chooseFiles,
  createVault,
  expect,
  fixture,
  PIN,
  settled,
  test,
  tiles,
  unlock,
} from './vault'

test('nothing readable is sent or stored', async ({ page, context, network }) => {
  const elsewhere: string[] = []
  context.on('request', (request) => {
    if (!/^(blob:|data:)/.test(request.url()) && !request.url().startsWith(network.url)) {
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
    expect(path).not.toMatch(/[?&](?!after=)/)
  }
  const api = network.exchanges.filter(({ path }) => path.startsWith('/api/'))
  expect(api.length).toBeGreaterThan(8)
  for (const { path, responseHeaders } of api) {
    expect(responseHeaders?.['cache-control'], path).toBe('no-store')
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
  expect(stored.cached.filter((path) => /^\/(api|_media|synthetic)/.test(path))).toEqual([])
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

test('chunks are refused without a session, and media links die with the lock', async ({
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
    .filter(({ method, path }) => method === 'GET' && /^\/api\/files\/.+\/parts\//.test(path))
    .map(({ path }) => path)
  expect(paths.length).toBeGreaterThan(1)
  for (const path of paths) expect((await request.get(path)).status(), path).toBe(401)
  const stale = await page.evaluate(() =>
    fetch(`/_media/${'A'.repeat(22)}`).then((response) => response.status),
  )
  expect(stale).toBe(410)
})
