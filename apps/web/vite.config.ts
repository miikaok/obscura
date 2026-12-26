import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { finish, launchImages } from './build/plugins.ts'

export default defineConfig({
  plugins: [react(), tailwindcss(), launchImages(), finish()],
  worker: { format: 'es' },
  build: {
    target: 'safari18.4',
    // Written next to the bundle without a reference to it, then moved away.
    sourcemap: 'hidden',
    // The CSP allows neither inline scripts nor data URLs.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    reportCompressedSize: false,
    chunkSizeWarningLimit: 600,
  },
})
