/** Soft deadline shared by network tools that must not abort proxied TLS requests. */
export class SoftTimeoutError extends Error {
  override name = 'TimeoutError'
}

export function beforeTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new SoftTimeoutError(message))
    }, timeoutMs)
    operation.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
