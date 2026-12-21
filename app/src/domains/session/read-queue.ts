/** A pane may request hundreds of listings or diffs over one SSH connection.
 *  Keep only the current demand queued, coalesce repeat requests in flight,
 *  and run one follow-up if a watcher invalidated a pending result. */
export function createReadQueue<T>(
  limit: number,
  read: (key: string) => Promise<T>,
  publish: (key: string, value: T) => void,
) {
  let wanted: ReadonlySet<string> = new Set()
  const pending = new Set<string>()
  const running = new Set<string>()
  function pump() {
    for (const key of pending) {
      if (running.size >= limit) return
      if (running.has(key)) continue
      pending.delete(key)
      running.add(key)
      void read(key).then(value => {
        if (wanted.has(key) && !pending.has(key)) publish(key, value)
      }).finally(() => {
        running.delete(key)
        pump()
      })
    }
  }
  return (keys: ReadonlySet<string>, refresh?: ReadonlySet<string> | null) => {
    for (const key of pending) if (!keys.has(key)) pending.delete(key)
    for (const key of keys) {
      if ((!wanted.has(key) && !running.has(key)) || refresh === null || refresh?.has(key)) pending.add(key)
    }
    wanted = keys
    pump()
  }
}
