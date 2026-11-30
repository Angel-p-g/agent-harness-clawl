import assert from 'node:assert/strict'
import test from 'node:test'
import { LlmError, resolveRetryPolicy, retryDelayMs, retryEligible, retrySleep } from '@dsh-mini/llm'

const policy = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: ['TRANSPORT', 'RATE_LIMIT'],
  backoff: { initialDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0 },
}, 'retry-policy test')

test('retryEligible honours maxRetries, retryable codes, and always mode', () => {
  const transport = new Error('fetch failed')
  assert.equal(retryEligible(policy, transport, 1), true)
  assert.equal(retryEligible(policy, transport, 2), true)
  assert.equal(retryEligible(policy, transport, 3), false, 'maxRetries 2 allows at most three requests')
  assert.equal(retryEligible(policy, new LlmError('bad request', 'INVALID_REQUEST'), 1), false)
  assert.equal(retryEligible(policy, new LlmError('rate limited', 'RATE_LIMIT'), 2), true)

  const always = resolveRetryPolicy({ mode: 'always' }, 'retry-policy test')
  assert.equal(retryEligible(always, new LlmError('anything', 'AUTH'), 99), true)
})

test('retryDelayMs grows exponentially, caps, jitters, and prefers Retry-After', () => {
  assert.equal(retryDelayMs(policy, undefined, 1), 500)
  assert.equal(retryDelayMs(policy, undefined, 2), 1000)
  assert.equal(retryDelayMs(policy, undefined, 3), 2000)
  assert.equal(retryDelayMs(policy, undefined, 4), 4000, 'the exponential schedule never exceeds maxDelayMs')
  assert.equal(retryDelayMs(policy, 7000, 1), 4000, 'a provider Retry-After hint is accepted but capped')

  const jittered = resolveRetryPolicy({
    mode: 'normal',
    backoff: { initialDelayMs: 1000, maxDelayMs: 10_000, jitterRatio: 0.5 },
  }, 'retry-policy test')
  assert.equal(retryDelayMs(jittered, undefined, 1, () => 0), 500, 'jitter reaches half the base delay downwards')
  assert.equal(retryDelayMs(jittered, undefined, 1, () => 1), 1500, 'jitter reaches half the base delay upwards')
})

test('retrySleep resolves after the delay, early on abort, and immediately for zero', async () => {
  const started = Date.now()
  await retrySleep(20, undefined)
  assert.ok(Date.now() - started >= 15, 'the requested delay elapsed')

  const controller = new AbortController()
  const sleeping = retrySleep(10_000, controller.signal)
  setTimeout(() => controller.abort(), 5)
  const abortedStarted = Date.now()
  await sleeping
  assert.ok(Date.now() - abortedStarted < 1000, 'an abort ends the sleep early')

  await retrySleep(0, undefined)
})
