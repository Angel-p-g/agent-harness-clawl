/** Soft deadline shared by network tools that must not abort proxied TLS requests. */
export class SoftTimeoutError extends Error {
  override name = 'TimeoutError'
}

/**
 * Consume a response body instead of cancelling it. Cancelling mid-body tears
 * down a proxied TLS connection and makes the runner reject the task with an
 * HTTPS verification error.
 */
export async function drainResponseBody(response: Response): Promise<void> {
  try {
    const reader = response.body?.getReader()
    if (reader === undefined) return
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
    reader.releaseLock()
  } catch {
    // The stream may already be closed or errored; never cancel it.
  }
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
