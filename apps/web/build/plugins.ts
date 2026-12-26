// Build steps that Vite does not cover: launch images, the service worker with
// an integrity-checked asset list, and source maps that never get deployed.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { build } from 'esbuild'
import type { Plugin, ResolvedConfig } from 'vite'
import phones from '../launch-images.json' with { type: 'json' }
import { allowStorage, placeFromEnvironment } from './storage.ts'

/** Not needed to start the app, so not downloaded in advance. */
const NOT_IN_SHELL = [/^\/synthetic\//, /^\/brand\/launch-/, /^\/_headers$/, /^\/robots\.txt$/]

export function launchImages(): Plugin {
  const links = phones.map(([width, height, ratio]) => {
    const media = `(device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${ratio}) and (orientation: portrait)`
    const href = `/brand/launch-${width}x${height}-${ratio}x.png`
    return `<link rel="apple-touch-startup-image" media="${media}" href="${href}" />`
  })
  return {
    name: 'obscura:launch-images',
    transformIndexHtml: (html) => html.replace('<!-- startup-images -->', links.join('\n    ')),
  }
}

export function finish(): Plugin {
  let config: ResolvedConfig
  return {
    name: 'obscura:finish',
    apply: 'build',
    configResolved(resolved) {
      config = resolved
    },
    async closeBundle() {
      const dist = join(config.root, config.build.outDir)
      const maps = join(config.root, 'sourcemaps')
      rmSync(maps, { recursive: true, force: true })
      mkdirSync(maps, { recursive: true })
      const files = readdirSync(dist, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
      for (const file of files.filter((name) => name.endsWith('.map'))) {
        renameSync(file, join(maps, relative(dist, file).replaceAll(sep, '__')))
      }

      const shell = files
        .map((file) => [`/${relative(dist, file).replaceAll(sep, '/')}`, file] as const)
        .filter(([url]) => !url.endsWith('.map') && !NOT_IN_SHELL.some((rule) => rule.test(url)))
        .map(([url, file]) => {
          const digest = createHash('sha256').update(readFileSync(file)).digest('base64')
          return [url === '/index.html' ? '/' : url, `sha256-${digest}`]
        })
        .sort(([a = ''], [b = '']) => a.localeCompare(b))
      // The headers count as well: installed apps keep the page together with the
      // policy it was served with, and must fetch both again when that changes.
      const place = placeFromEnvironment(process.env)
      let headers = readFileSync(join(dist, '_headers'), 'utf8')
      if (place) {
        headers = allowStorage(headers, place)
        writeFileSync(join(dist, '_headers'), headers)
        writeFileSync(join(dist, 'storage.json'), `${JSON.stringify(place)}\n`)
      }
      const version = createHash('sha256')
        .update(JSON.stringify([shell, headers]))
        .digest('hex')
        .slice(0, 12)
      const { outputFiles } = await build({
        entryPoints: [join(config.root, 'src/sw/sw.ts')],
        bundle: true,
        minify: true,
        format: 'iife',
        target: 'safari18.4',
        write: false,
        define: { __SHELL__: JSON.stringify(shell), __VERSION__: JSON.stringify(version) },
      })
      writeFileSync(join(dist, 'sw.js'), outputFiles[0]?.contents ?? '')
    },
  }
}
