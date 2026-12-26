// Draws the icons, iOS launch images and the README banner from the logo geometry.
// Run by hand when the logo changes; the results are committed.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { MARK, moonPath, pinholeRadius } from '../apps/web/src/components/logo-path.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const web = join(root, 'apps/web')
const out = join(web, 'public/brand')
const room = '#0b0b0c'
const mark = [
  `<circle cx="50" cy="50" r="${MARK.radius}" fill="${MARK.dark}"/>`,
  `<path d="${moonPath(1)}" fill="${MARK.light}"/>`,
  `<circle cx="50" cy="${MARK.pinholeY}" r="${pinholeRadius(1)}" fill="${MARK.light}"/>`,
].join('')

/** [CSS width, CSS height, pixel ratio] of every iPhone that runs iOS 18.4. */
const phones = [
  [375, 667, 2],
  [375, 812, 3],
  [390, 844, 3],
  [393, 852, 3],
  [402, 874, 3],
  [414, 896, 2],
  [414, 896, 3],
  [420, 912, 3],
  [428, 926, 3],
  [430, 932, 3],
  [440, 956, 3],
]

mkdirSync(out, { recursive: true })
writeFileSync(
  join(out, 'icon.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="6 6 88 88">${mark}</svg>\n`,
)
const browser = await chromium.launch()
const page = await browser.newPage()
async function draw(name, width, height, size) {
  await page.setViewportSize({ width, height })
  await page.setContent(
    `<style>body{margin:0;height:100vh;display:grid;place-items:center;background:${room}}</style>
     <svg viewBox="0 0 100 100" width="${size}" height="${size}">${mark}</svg>`,
  )
  await page.screenshot({ path: join(out, name) })
}
await draw('icon-192.png', 192, 192, 172)
await draw('icon-512.png', 512, 512, 460)
await draw('icon-maskable-512.png', 512, 512, 380)
await draw('apple-touch-icon.png', 180, 180, 152)
for (const [width, height, ratio] of phones) {
  await draw(`launch-${width}x${height}-${ratio}x.png`, width * ratio, height * ratio, 96 * ratio)
}

const scene = readFileSync(join(out, 'welcome.jpg')).toString('base64')
await page.setViewportSize({ width: 1200, height: 630 })
await page.setContent(
  `<style>
     body{margin:0;height:100vh;display:grid;place-content:center;justify-items:center;gap:34px;
       background:linear-gradient(${room}22,${room}88),url(data:image/jpeg;base64,${scene}) center bottom/cover ${room};
       color:${MARK.light};font:300 58px 'Helvetica Neue',Arial,'Liberation Sans',sans-serif;letter-spacing:.42em}
     span{margin-right:-.42em}
   </style>
   <svg viewBox="8 8 84 84" width="190" height="190">${mark}</svg><span>OBSCURA</span>`,
)
await page.screenshot({ path: join(root, 'assets/og-card.jpg'), quality: 90 })
await browser.close()
writeFileSync(join(web, 'launch-images.json'), `${JSON.stringify(phones)}\n`)
