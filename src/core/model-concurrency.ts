interface Waiter {
  signal?: AbortSignal
  abort: () => void
  enter: () => void
  reject: (error: unknown) => void
}
interface ModelSlots { active: number; limit: number; waiting: Waiter[] }

/** One FIFO per effective provider/model, spanning every Session and repository in the service. */
export class ModelConcurrency {
  private readonly groups = new Map<string, ModelSlots>()
  private closed = false

  private pump(key: string, slots: ModelSlots) {
    while (!this.closed && slots.active < slots.limit && slots.waiting.length)
      slots.waiting.shift()!.enter()
    if (!slots.active && !slots.waiting.length) this.groups.delete(key)
  }

  setLimit(key: string, limit: number) {
    const slots = this.groups.get(key)
    if (!slots) return
    slots.limit = limit
    this.pump(key, slots)
  }

  async run<T>(key: string, limit: number, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Git commit service is closed')
    signal?.throwIfAborted()
    let slots = this.groups.get(key)
    if (!slots) {
      slots = { active: 0, limit, waiting: [] }
      this.groups.set(key, slots)
    }
    const group = slots
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        reject,
        abort: () => {
          const index = group.waiting.indexOf(waiter)
          if (index !== -1) group.waiting.splice(index, 1)
          reject(signal?.reason)
          this.pump(key, group)
        },
        enter: () => {
          signal?.removeEventListener('abort', waiter.abort)
          group.active++
          resolve()
        },
      }
      group.waiting.push(waiter)
      signal?.addEventListener('abort', waiter.abort, { once: true })
      this.pump(key, group)
    })
    try {
      if (this.closed) throw new Error('Git commit service is closed')
      signal?.throwIfAborted()
      return await task()
    } finally {
      group.active--
      this.pump(key, group)
    }
  }

  close() {
    this.closed = true
    for (const group of this.groups.values()) {
      for (const waiter of group.waiting.splice(0)) {
        waiter.signal?.removeEventListener('abort', waiter.abort)
        waiter.reject(new Error('Git commit service is closed'))
      }
    }
    this.groups.clear()
  }
}
