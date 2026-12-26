/** iOS overlays the keyboard without resizing the layout, so measure it. */
export function trackKeyboard(): void {
  const viewport = window.visualViewport
  if (!viewport) return
  const update = () => {
    const covered = window.innerHeight - viewport.height - viewport.offsetTop
    // Browser toolbars also change these numbers, but by less than a keyboard.
    const height = covered > 120 && viewport.scale === 1 ? Math.round(covered) : 0
    document.documentElement.style.setProperty('--keyboard', `${height}px`)
  }
  viewport.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
}
