# api-key — API key 规范

「一个可用 provider API key 长什么样」的唯一规范定义，供所有把 key 放进 HTTP 头的 adapter 共享。`normalizeApiKey` 去首尾空白并校验字符集，返回可用的 key 或拒绝原因。

对应源码：[packages/llm/llm/src/api-key.ts](../../packages/llm/llm/src/api-key.ts)

## 使用示例

```ts
import { normalizeApiKey } from '@dsh-mini/llm'

console.log(normalizeApiKey('  sk-abc123  '))   // { ok: true, value: 'sk-abc123' }
console.log(normalizeApiKey('   '))             // { ok: false, reason: 'empty' }
console.log(normalizeApiKey('sk abc'))          // { ok: false, reason: 'illegalCharacters' }
```

## 说明

- 先去首尾空白（`.trim()`）——`.env` 行、shell 导出、凭证缝都会带进换行/空格，这一步是静默的，因为带空白的 key 只有一种无歧义读法。
- 字符集是 `^[\x21-\x7E]+$`（可打印 ASCII，空格除外）：这是**传输层不变量**而非某家 provider 的政策——含空格或非 ASCII 的值 `fetch` 无法构造成合法 HTTP 头，根本到不了 provider。
- 本模块是零依赖叶子，`index.ts` 的 `assertUsableApiKey` 复用它的判定并把 `empty`/`illegalCharacters` 翻译成带稳定 code 的 `LlmError`；两个 adapter 共享这一份诊断，而不是各写一份近似副本。
