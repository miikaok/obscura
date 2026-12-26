import { registerServiceWorker } from '@obscura/sdk'
import { createRoot } from 'react-dom/client'
import { App } from './app/app'
import { startLayers } from './app/layers'
import { start, startLockPolicy } from './app/session'
import { trackKeyboard } from './app/viewport'
import './styles.css'

startLockPolicy()
startLayers()
trackKeyboard()

const container = document.getElementById('app')
if (container) createRoot(container).render(<App />)

void start()
if ('serviceWorker' in navigator) registerServiceWorker().catch(() => {})
