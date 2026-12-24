# AGENT.md — 仓库约定（写给 AI 代理）

本文件约束 AI 代理在此仓库中的工作方式。给用户的说明见 [README.md](README.md)。

## 项目概况

- 单文件用户脚本项目：`scripts/学习通 AI 助手（DeepSeek 自动答题）.user.js`（无构建、无依赖、无 package.json）。
- 上游原始脚本来自 ScriptCat 脚本页 9018，快照保存在 `sources/学习通 AI 助手（DeepSeek 自动答题）.user.js`（v3.0.0）。
- 维护版位于 `scripts/`（v3.0.1 起），协议 MIT（`@license MIT`）。

## 目录职责与边界

| 路径 | 角色 | 规则 |
| --- | --- | --- |
| `scripts/学习通 AI 助手（DeepSeek 自动答题）.user.js` | 实际交付 / 安装的脚本 | **唯一需要修改的文件** |
| `sources/学习通 AI 助手（DeepSeek 自动答题）.user.js` | 上游快照，用于对照与回溯 | 只读参考，不要修改、不要删除 |
| `Temp/` | 本地调试脚本（ego-browser / CDP 检查脚本）与截图 | 已被 `.gitignore` 忽略，可随意清理 |
| `README.md` / `AGENT.md` / `LICENSE` | 文档与许可 | 变更功能时同步更新 README 的「相对上游改动」 |

文件名含空格与中文括号，脚本命令与文档链接中务必加引号。

## 修改规范

1. 修改前先阅读脚本顶部的「使用前必读」注释块与 `CONFIG` 对象，了解现有功能与配置项。
2. 保持单文件 IIFE、`'use strict'`、无外部构建、无新增运行时依赖（仅保留 Headers 现有的 `@require html2canvas`）。
3. 保持 UserScript 头部元数据：`@name`、`@namespace` 一般不改；功能变更时递增 `@version`（当前 3.0.1）；保持 `@license MIT`。
4. 代码风格：2 空格缩进、中文注释说明「为什么」；非关键错误用 `try/catch` 静默或 `console.warn('[CXAI] ...')`，不要中断整轮流程。
5. 新增面板文案用中文；`setConfigByPath` / `SETTINGS_SCHEMA` 结构不要随意破坏。
6. 校验：修改后执行
   ```powershell
   node --check "scripts/学习通 AI 助手（DeepSeek 自动答题）.user.js"
   ```
   无输出且退出码 0 视为通过。没有自动化测试；如做页面验证，只能用真实学习通页面 + DeepSeek 页，且不得把登录凭据、截图、真实答案提交进仓库。

## 已知技术陷阱（防回归）

脚本以 ScriptCat（油猴类）沙箱运行，且学习通题目渲染在多层嵌套 iframe 中，以下坑已踩过，改动相关代码时请注意：

- **跨 realm `instanceof` 不可靠**：工作 iframe 里的 `HTMLTextAreaElement` 在脚本沙箱 realm 下 ` instanceof HTMLTextAreaElement` 为 `false`，用 `HTMLInputElement` 的 value setter 写 textarea 会抛 `TypeError: Illegal invocation`。统一用 `tagOf(el)` 判断，`setNativeValue` 按元素所属 window（`el.ownerDocument.defaultView`）的原型取 setter，并保留 `el.value = value` 兜底。
- **`getComputedStyle(el)` 跨 realm**：`isVisible` 必须优先用 `el.ownerDocument.defaultView.getComputedStyle(el)`，失败再退回全局版本。
- **UEditor 实例查找**：新版学习通填空 / 简答的 UEditor 挂在题目所在嵌套 iframe 的主世界 `window.UE`，不是顶层 `PAGE_WINDOW.UE`，也不是沙箱的 `defaultView.UE`。`getUEditor` 会从 `unsafeWindow` 与元素文档两路递归收集各 iframe `contentWindow.UE`，按 `UE.instants[*].key === textarea.id` 匹配。
- **填空 textarea 是隐藏的**：UEditor 会 `display:none` 掉 `answerEditor*` textarea，提交值靠编辑器 `sync()` 回写。不能用 `isVisible` 直接过滤填空框，否则 blanks 为 0、填空题会被误判成简答题。用 `getBlankFields` / `readBlankField` / `fillBlanks` 的三件套。
- **暂存会重载题目 iframe**：`#tempsave` 点击后 `frame_content` 重载并复位滚动位置，旧节点会失联。靠 `resolveElement` 与题干指纹重定位，不要缓存 DOM 节点跨暂存使用。
- **UEditor 残留工具栏**：隐藏的笔记 / 草稿编辑器被滚出视口后，其 `toolbarbox` 会被丢进 `#edui_fixedlayer` 形成左侧多余面板。`sanitizeFloatingEditorToolbars` 只隐藏所属 `.edui-editor` 为 0×0 的条；正常可见编辑器的悬浮工具栏不要动。

## Git 规则

- **仅当用户明确说明 / 要求时才执行 git 提交或推送**；用户未说明时只改文件，不要自行 `git commit` / `git push`。
- 当前目录默认尚未初始化 git 仓库；需要提交时按用户指示初始化或使用现有仓库。
- 提交前确认 `Temp/` 未被跟踪（已在 `.gitignore` 中）；不要提交凭据、cookies、答题截图等敏感数据。
- 提交信息用简洁中文，描述实际改动（例如「修复学习通填空 UEditor 回填与简答写入」）。

## 许可

MIT，见 [LICENSE](LICENSE)。上游脚本头部标注 `@license MIT`。
