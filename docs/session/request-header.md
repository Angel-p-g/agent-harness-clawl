# request-header — 请求头折叠与比较

从 `request/header` 事件重建任意请求所处时代的规范 `EpochHeader`，并提供逐字段相等比较，避免记录未变化的头。

对应源码：[packages/core/session/src/request-header.ts](../../packages/core/session/src/request-header.ts)

## 使用示例

```ts
import { foldRequestHeader, headerEquals } from '@dsh-mini/session'

const a = foldRequestHeader(events)   // 最新一次 request/header 之后的规范头
const b = foldRequestHeader(events)
console.log(a !== undefined && headerEquals(a, b))   // true
```

## 说明

- `canonicalHeader` 规范化：空工具列表变缺失字段，与请求构造保持一致；`foldRequestHeader` 折叠日志前缀得到当前生效头。
- `headerEquals` 逐字段比较 config、adapterDefaults、tools；工具 schema 按序比较。
- `Session.requestHeader()` 是同一折叠的实时增量形态（O(新事件)），纯离线路径用 `foldRequestHeader`。
