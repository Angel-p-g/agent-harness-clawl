# 插件作者指南：新增一个工具

本文面向在 `dsh-mini` 中新增能力的贡献者，只讲本仓库的落地约定。Cordis 的插件、服务、事件与副作用机制见 [Cordis 教程](cordis-tutorial.md)；包依赖方向与运行时结构见 [架构设计](architecture.md)。

主线是一个 model-facing 工具的完整流程：建包 → 写插件入口 → 定义工具 → 装配进 bundle → 测试 → 同步文档。

## 1. 先决定改哪一层

| 需求 | 落点 |
|---|---|
| 给模型一个新命令 | 新增 tool 包，消费已有服务 |
| 接入新的外部能力（搜索、抓取、存储） | service definition + provider；工具不变 |
| 加策略、观测、纠偏 | 监听已有事件（`tools/*`、`agent/*`、`web/*`） |
| 改 turn/step 语义 | 先改 `core/agent` 契约，不在工具里绕 |

依赖方向是单向的：工具依赖服务定义，不 import 具体 provider；provider 不 import 工具。违反方向会让替换后端或测试变难。

目录与命名：

- 单工具包：`packages/<域>/tool-<命令>/`，例如 `packages/fs/tool-fs/`、`packages/web/tool-web/`。
- provider 包：`<能力>-<厂商>`，例如 `web-search-tavily`、`web-fetch-http`。
- 模型可见的工具命令用连字符：`text-stats`、`web-fetch`；包名用 `@dsh-mini/` 前缀，两者不在同一层。

## 2. 包骨架

`package.json` 以现有包为模板。工具包通常只需要 peer 依赖（运行时由宿主提供），dev 依赖用于本地类型检查：

```json
{
  "name": "@dsh-mini/tool-text-stats",
  "version": "0.1.0-alpha.0",
  "description": "Model-facing text statistics over ctx.fs",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": {
    ".": {
      "types": "./src/index.ts",
      "default": "./src/index.ts"
    },
    "./src/*": "./src/*",
    "./package.json": "./package.json"
  },
  "files": ["lib", "src"],
  "peerDependencies": {
    "@dsh-mini/cordis": "workspace:*",
    "@dsh-mini/fs": "workspace:*",
    "@dsh-mini/tools": "workspace:*"
  },
  "devDependencies": {
    "@dsh-mini/cordis": "workspace:*",
    "@dsh-mini/fs": "workspace:*",
    "@dsh-mini/tools": "workspace:*"
  }
}
```

目录约定：

```text
packages/fs/tool-text-stats/
├── package.json
└── src/
    ├── index.ts     # 插件入口：name / inject / Config / apply
    └── state.ts     # 可独立测试的纯函数
```

本仓库的测试统一放在根 `tests/*.spec.ts`。需要新增 workspace 依赖时，在仓库根运行 `pnpm install`（使用 `.local/` 下的本地工具）。

## 3. 插件入口契约

```ts
import type { Context } from '@dsh-mini/cordis'

export const name = 'tool-text-stats'
export const inject = ['tools', 'fs']
export function apply(ctx: Context): void {
  // 注册工具、prompt section、监听器；全部是 effect
}
```

规则：

1. **只使用命名导出，不要 `export default apply`。** loader 取 `exports.default ?? exports`；一旦有默认导出，同模块的 `name` 与 `inject` 会被丢弃，启动时表现为 `cannot get property "tools" without inject`。
2. `inject` 必须列出 `apply` 里实际访问的每个服务（`tools`、`systemPrompt`、`agents`、`fs`……）。服务未就绪时插件保持 pending，就绪后自动激活；漏写则在首次访问时抛错。
3. 配置用 schemastery 声明，默认值由它填充。`Config` 的字段可以是可选的，`apply` 收到的已经是解析后的值：

```ts
import z from '@dsh-mini/schemastery'

export interface Config {
  maxFileBytes?: number
}

export const Config: z<Config> = z.object({
  maxFileBytes: z.number().step(1).min(1).default(1_000_000),
})
```

4. 所有注册都通过 `ctx.*` 完成，卸载时自动撤销。需要定时器或外部句柄时用 `ctx.effect()` 返回清理函数，不要手工维护全局状态。
5. 全局注册 vs agent 作用域注册：`ctx.tools.register()` 在插件上下文里注册是全局可见；在 `agent.ctx` 或 `agent/setup` 的 scoped context 里注册，只对该 agent 可见。`ctx.tools.restrict()` 只在 scoped context 有效。

## 4. Cookbook：新增 `text-stats` 工具

### 4.1 定义

沿用第 3 节的 `Config`（`maxFileBytes`）。

```ts
/** Model-facing `text-stats`: count lines, words, and characters in one UTF-8 file. @module @dsh-mini/tool-text-stats */
import type { Context } from '@dsh-mini/cordis'
import type {} from '@dsh-mini/fs'
import { defineTool } from '@dsh-mini/tools'

export const name = 'tool-text-stats'
export const inject = ['tools', 'fs']

/** Pure counting logic, kept out of the tool body for direct testing. */
export function countText(text: string): { lines: number; words: number; characters: number } {
  const trimmed = text.trim()
  return {
    lines: text.length === 0 ? 0 : text.split('\n').length,
    words: trimmed.length === 0 ? 0 : trimmed.split(/\s+/u).length,
    characters: [...text].length,
  }
}

export function apply(ctx: Context, config: Config): void {
  const maxFileBytes = config.maxFileBytes ?? 1_000_000

  ctx.tools.register(defineTool({
    name: 'text-stats',
    description: 'Count lines, words, and characters in a UTF-8 text file.',
    parameters: {
      path: { type: 'string', required: true, description: 'File to inspect.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          lines: { type: 'integer', required: true },
          words: { type: 'integer', required: true },
          characters: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.path}: ${value.lines} lines, ${value.words} words, ${value.characters} characters`,
      }],
    },
    async execute(args, exec) {
      const target = await ctx.fs.resolve(args.path, { signal: exec.signal })
      const info = await ctx.fs.stat(target, exec.signal)
      if (info === undefined) throw new Error(`file not found: ${target.displayPath}`)
      if (info.type !== 'file') throw new Error(`not a regular file: ${target.displayPath}`)
      if (info.size !== undefined && info.size > maxFileBytes) {
        throw new Error(`file is larger than ${maxFileBytes} bytes`)
      }
      const text = await ctx.fs.readText(target, exec.signal)
      return { path: target.displayPath, ...countText(text) }
    },
  }))
}
```

### 4.2 工具契约要点

- **参数 schema 只表达类型与 required。** DSL 支持 `type`、`required`、`description`、`enum`、`const`、`items`、`oneOf`，不支持 `minItems` / `maxLength` / 范围。条数、长度、范围、非空字符串都在 `execute` 里校验，抛出的错误会变成模型可见的工具错误。
- **`execute` 返回纯 JSON 值，必须匹配 `output.schema`。** 不匹配会以 `INVALID_TOOL_OUTPUT` 失败。人类可读文本由 `render` 生成，不要混进返回值。
- **`render(args, value)` 必须是纯函数且不能抛异常。** 它会在会话回放、TUI 重绘时被再次调用；需要 I/O 或可能失败的计算放在 `execute`。
- **尊重 `exec.signal`。** 所有异步工作都要转发或观察取消信号；工具被取消后不再写共享状态。
- **错误即结果。** 基础设施错误（文件不存在、网络失败）直接抛出；seam 提供结构化错误类型时（`FsError`、`WebError`）保留错误码，便于策略与经验层识别。
- **`output.render` 是模型可见内容。** 外部网页内容要加不可信提示；不要把凭据、Cookie 或原始异常堆栈拼进去。
- **`isConcurrencySafe` 只在没有父级共享可变状态时返回 true。** 声明后同组工具调用会并发执行；共享状态必须要么可交换、要么失败关闭。
- **`when` 控制某一步是否暴露工具。** 依赖的服务可能未就绪时（例如没有搜索凭据），用 `ctx.tools.register(def, { when: ({ modelSelection }) => ctx.web.searchReady(modelSelection.provider) })` 在该步隐藏，而不是让模型调用必然失败的工具（此时插件需要额外 `inject: ['web']`）。
- **终局工具用 `exec.concludeTurn()`。** 子 Agent 的 `submit_evidence` 就是例子：调用即结束当前 turn。只能标记成功结果。
- **`timeoutMs` 是协作式预算**，只作为部署超时策略的元数据，不会发送给模型；声明它意味着实现能在信号中止后收敛。
- **路径解析要考虑会话工作目录。** 上面的示例用 `ctx.fs.resolve()` 的默认行为；需要与 `read` 工具一致时，注入 `workingDirectory` 并按 `tool-fs` 的 `sessionResolveOptions()` 传入 `cwd`。

### 4.3 装配进 bundle

基础 bundle 的 `packages/bundle/base/package.json` 增加依赖：

```json
"@dsh-mini/tool-text-stats": "workspace:*"
```

`packages/bundle/base/cordis.patch.yml` 增加一行（`id` 在同一层内唯一）：

```yaml
- insert:
    - id: text-stats
      name: '@dsh-mini/tool-text-stats'
      config:
        maxFileBytes: 1000000
```

然后：

```sh
pnpm install
./.local/node/bin/node --import tsx apps/cli/src/bin.ts --dump-config
```

`--dump-config` 应显示 `text-stats <- file:///.../tool-text-stats/src/index.ts`。行顺序不表达加载顺序；激活由服务与 `inject` 决定。覆盖配置时按 `id` 整行替换 `config`，不做深合并。

### 4.4 测试

至少三层，按需要取舍：

1. **纯函数**：`countText` 这类不依赖上下文的逻辑直接断言。
2. **装配冒烟**：用 `bootProfile({ profile: 'headless', home: false })` 启动真实插件树，确认工具进入注册表：

```ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { bootProfile } from '../apps/cli/src/boot.ts'

test('registers text-stats', async (t) => {
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  t.after(() => ctx.fiber.dispose())
  const tool = ctx.tools.definitions().find(definition => definition.name === 'text-stats')
  assert.ok(tool)
})
```

3. **完整调用链**：工具行为依赖模型、取消或会话状态时，参考 `tests/subagent.spec.ts`、`tests/cli-e2e.spec.ts` 的假 LLM 服务器模式，显式断言请求内容与 `tool/result`。

测试放在根 `tests/*.spec.ts`，使用 `node:test`，并显式运行目标文件：

```sh
./.local/node/bin/node --import tsx --test tests/tool-text-stats.spec.ts
```

## 5. 新增服务或 provider（简述）

工具需要的新能力先做成 seam，而不是写进工具：

1. **定义包**（`packages/<域>/<服务>/`）导出抽象 `Service`、类型与事件，并做类型补全：

```ts
import { Service } from '@dsh-mini/cordis'

declare module '@dsh-mini/cordis' {
  interface Context {
    foo: FooService
  }
}

export abstract class FooService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'foo')
  }
  abstract run(input: string, signal: AbortSignal): Promise<string>
}
```

2. **provider 包**继承或注册实现，声明自己的 `inject`；就绪检查、降级与错误码留在 seam 层。
3. **消费方**只 `inject: ['foo']`，不 import provider。替换后端只需换 bundle 里的一行。
4. provider 的装配同样通过 bundle patch；`web-*` 的搜索/抓取降级语义见 [web 搜索设计](web-search-design.md)。

## 6. 常见坑

| 现象 | 原因与修正 |
|---|---|
| `cannot get property "tools" without inject` | 包里有 `export default apply`，`name` / `inject` 被丢弃；改为命名导出 |
| `tool "x" is already registered` | 同名工具重复注册；检查插件是否被重复装载，或注册到了错误的 scope |
| 模型收到 `invalid arguments` | 参数没通过 schema；schema 只表达类型，业务范围要在 `execute` 里再校验 |
| `INVALID_TOOL_OUTPUT` | 返回值与 `output.schema` 不一致；所有返回路径都要匹配 |
| 回放时渲染崩溃 | `render` 里做了 I/O、读了外部状态或抛异常；保持纯函数 |
| 取消后仍有工作完成 | 没有转发 `exec.signal`；长任务要传播取消 |
| `restrict() names unknown global tool` | 限制只能命名当前全局存在的工具；先确认注册顺序或改用 scoped 注册 |
| `--dump-config` 看不到新行 | bundle `package.json` 未加依赖、未 `pnpm install`，或 patch 的 `id`/`name` 写错 |
| 文档与代码不一致 | 新工具/新服务必须同步 `docs/tool-catalog.md`、README 工具表与架构文档 |

## 7. 提交前检查清单

- [ ] 包名、目录、工具命令符合命名规则；`private: true`、入口 `src/index.ts`。
- [ ] 插件只用命名导出，`name` / `inject` / `Config` / `apply` 齐全。
- [ ] `execute` 校验 schema 表达不了的约束，并尊重 `exec.signal`。
- [ ] `output.schema` 覆盖所有返回路径；`render` 纯函数且不抛异常。
- [ ] 并发安全声明与共享状态一致；需要条件可见时使用 `when`。
- [ ] 装配进 bundle 并运行过 `--dump-config`。
- [ ] 纯函数、装配冒烟、必要的调用链测试通过；`pnpm typecheck` 通过。
- [ ] 同步 `docs/tool-catalog.md`、README、`docs/architecture.md` 与 `docs/roadmap.md`（涉及阶段进度时）。
