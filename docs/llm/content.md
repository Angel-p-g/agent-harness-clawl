# content — 内容块与请求投影

内容块结构辅助：判定内容是否含图片/文件、把文件/图片投影成确定性文本、解析图片执行世界访问路径、按路由投影工具更新。核心是把「耐久结构化引用」在发往 provider 前翻译成模型可见的稳定文本句柄。

对应源码：[packages/llm/llm/src/content.ts](../../packages/llm/llm/src/content.ts)

## 使用示例

```ts
import { contentHasImage, fileHandleText } from '@dsh-mini/llm'
import { AttachmentId } from '@dsh-mini/attachment'
import type { ContentBlock } from '@dsh-mini/llm'
import type { FileAttachmentRef } from '@dsh-mini/attachment'

const text: readonly ContentBlock[] = [{ type: 'text', text: 'no media' }]
console.log(contentHasImage(text))            // false

const ref: FileAttachmentRef = {
  attachmentId: AttachmentId('sha256:deadbeef'),
  name: 'notes.txt',
  bytes: 12,
}
console.log(fileHandleText(ref, '/tmp/notes.txt'))
// [File "notes.txt" (12 bytes, sha256:deadbeef): verbatim read-only copy saved at "/tmp/notes.txt". …]
```

## 说明

- `contentHasImage` / `contentHasFile` 是全仓共享的「内容是否含图/文件」判定，所有图片策略（能力门禁、文本化序列化、压缩扫描）都复用它，避免各自实现漂移。
- 文件从不原生发给 provider：`projectFilesToText` 把每个 `file` 块替换成 `fileHandleText` 句柄；`projectImagesForTextModel` 对纯文本模型同理替换为 `textOnlyImageText`。
- `projectToolUpdates` 按路由的 `toolUpdate` 模式（`'in-history'`/`'addition-only'`）折叠 `ToolHistory`，产出 provider 声明与过滤后的历史。
- `requiredImageOffload` 计算「还需卸载几张最旧保留图」才能塞进路由预算，供 `IMAGE_OFFLOAD_REQUIRED` 失败使用。
