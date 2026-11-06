# attribution — 产品身份与 User-Agent

集中维护 provider 请求的非机密产品身份（`User-Agent`），避免各 adapter 各自拼写导致漂移。版本号从包自身 `package.json` 读取，保证与发布版本一致。

对应源码：[packages/llm/llm/src/attribution.ts](../../packages/llm/llm/src/attribution.ts)

## 使用示例

```ts
import { APP_IDENTITY, attributionHeaders, userAgent } from '@dsh-mini/llm'

console.log(userAgent())
// deepseek-harness/0.1.0-alpha.0 (+https://github.com/deepseek-ai/deepseek-harness)

console.log(attributionHeaders())
// { 'user-agent': 'deepseek-harness/0.1.0-alpha.0 (+https://github.com/deepseek-ai/deepseek-harness)' }

const whiteLabel = { product: 'acme-agent', version: '1.0.0', url: 'https://acme.example' }
console.log(attributionHeaders(whiteLabel)['user-agent'])   // acme-agent/1.0.0 (+https://acme.example)
```

## 说明

- `APP_IDENTITY` 是默认身份，`userAgent`/`attributionHeaders` 省略参数时回退到它；**无法完全抑制 attribution**——传 `identity` 只能换成白标身份。
- 头名小写（HTTP 字段名在线上不区分大小写）；返回的只有 `user-agent` 一项，直接 merge 进 provider 请求即可。
- 这是非机密身份：不得放入密钥、本地路径、session id、prompt 文本或任何逐请求变化的值。
