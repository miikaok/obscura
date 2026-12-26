/**
 * Long work the user is waiting for. While it runs the screen stays on, because
 * a dark screen hides the page, which locks the vault and stops the work.
 */
export class Activity {
  #running = 0
  #screen: Promise<WakeLockSentinel | undefined> | undefined

  get busy(): boolean {
    return this.#running > 0
  }

  async during<T>(work: () => Promise<T>): Promise<T> {
    this.#running++
    this.#screen ??= navigator.wakeLock?.request('screen').catch(() => undefined)
    try {
      return await work()
    } finally {
      this.#running--
      if (!this.busy) this.end()
    }
  }

  end(): void {
    void this.#screen?.then((lock) => lock?.release())
    this.#screen = undefined
  }
}
