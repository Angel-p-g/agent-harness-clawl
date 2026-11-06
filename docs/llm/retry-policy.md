# retry-policy — 请求重试策略

provider 拥有的模型请求重试策略：配置、schema 与解析。adapter 按注册路由暴露一份已解析策略，可选的 `dsh-llm-retry` 插件在 agent 的失败步骤扩展点（`agent/request-error`）执行它。

对应源码：[packages/llm/llm/src/retry-policy.ts](../../packages/llm/llm/src/retry-policy.ts)

## 使用示例

```ts
import { resolveRetryPolicy } from '@dsh-mini/llm'

// 省略配置 → 取「normal」默认：最多重试 5 次，退避 500ms 起步。
const normal = resolveRetryPolicy(undefined, 'provider: retryPolicy')
console.log(normal.mode, normal.maxRetries)            // 'normal' 5

// 显式配置：无上限重试，初始退避 1s。
const always = resolveRetryPolicy({ mode: 'always', backoff: { initialDelayMs: 1000 } }, 'provider: retryPolicy')
console.log(always.mode, always.initialDelayMs)        // 'always' 1000
```

## 说明

- `RetryPolicyConfig` 是 `normal`（有界瞬态重试，按 `retryableCodes` 过滤）与 `always`（每个失败都重试直到成功/取消/卸载）的联合。
- `resolveRetryPolicy` 校验、补默认值、脱钩（deep-freeze）后返回不可变策略，供注册状态安全持有；`RetryPolicySchema` 是嵌入各 provider 配置的 Cordis schema。
- 退避是有界指数退避 + 对称抖动（`jitterRatio`），本地延迟与 provider 提供的 `providerRetryAfterMs` 都受 `maxDelayMs` 约束。
- 默认 `retryableCodes` 只含瞬态失败（`EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`）；凭证错误等确定性失败**不在**其中，避免无意义重试。
