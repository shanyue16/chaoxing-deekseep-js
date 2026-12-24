# chaoxing-deekseep-js

学习通（超星）AI 助手用户脚本，配合 DeepSeek 网页版自动完成作业 / 考试 / 章节测验的作答。
本仓库在 ScriptCat 社区上游脚本的基础上维护修复版本。

- 上游脚本页：<https://scriptcat.org/zh-CN/script-show-page/9018>（原始快照存于 `sources/`）
- 当前维护版本：`scripts/学习通 AI 助手（DeepSeek 自动答题）.user.js`（`@version 3.0.1`）
- 许可协议：MIT，见 [LICENSE](LICENSE)

## 功能特性

- 双标签页协作：学习通答题页 + `https://chat.deepseek.com/`，两个标签页装同一个脚本，通过 GM 存储互传任务与答案。
- 文字优先、截图兜底：纯文本题直接发题干；含图片 / 公式 / 学习通私有加密字体（`.font-cxsecret`，自动解密还原）时改走截图。
- 多题型回填：
  - 单选 / 多选 / 判断：调用学习通自身选项逻辑；
  - 填空：兼容原生 `textarea` 与新版 UEditor 富文本填空（走 UEditor `setContent` + `sync` 回隐藏 textarea）；
  - 简答：UEditor API → iframe body → textarea 多级兜底，写入后 `sync` 并点保存。
- 后台保活：Worker 计时器防节流 + 静音音频保活 + 页面可见性伪装。
- 自动暂存、断点续传（跳过已答题目）、回填自愈（暂存重渲染后按题号 / 题干指纹重定位）。
- 控制面板「重置未答」：一键清空当前页面所有题目的作答状态（选项、隐藏答案域、填空 / 简答内容、答题卡标记）。
- 自动清理学习通隐藏 UEditor 残留的悬浮工具栏，避免页面左侧叠出多余面板。

## 目录结构

```
.
├── README.md                 # 项目说明（本文件）
├── AGENT.md                  # 面向 AI 代理的仓库约定与注意事项
├── LICENSE                   # MIT 协议全文
├── .gitignore                # 忽略 Temp/
├── sources/                  # 来自 ScriptCat 脚本页 9018 的上游原始脚本（只读参考）
│   └── 学习通 AI 助手（DeepSeek 自动答题）.user.js   # 上游 v3.0.0
├── scripts/                  # 本项目维护、需要修改的文件
│   └── 学习通 AI 助手（DeepSeek 自动答题）.user.js   # 修复版 v3.0.1
└── Temp/                     # 本地调试脚本与截图缓存（已被 .gitignore 忽略）
```

> `sources/` 仅作上游对照，不直接安装；实际使用的是 `scripts/` 下的文件。

## 安装与使用

1. 在 Chrome / Edge 中安装 [ScriptCat](https://scriptcat.org/) 扩展。
2. 将 `scripts/学习通 AI 助手（DeepSeek 自动答题）.user.js` 导入 ScriptCat（或直接新建脚本后粘贴内容）。
3. 打开两个标签页：
   - 学习通答题页（作业 `…/mooc2/work/dowork…`、考试整卷预览页或章节测验）；
   - <https://chat.deepseek.com/>，并先登录。
4. 在答题页右侧悬浮面板点「开始识别」，DeepSeek 标签页保持打开即可。
5. 默认答完自动提交；作业 / 考试若不想自动交卷，可在面板设置中关闭「答完自动提交」。

脚本顶部注释包含完整使用说明与 `CONFIG` 配置项说明（字体解密、文字 / 截图策略、分组大小、自动暂存、保活开关等）。如果学校使用自建超星域名，可自行补充 `@match`。

## 相对上游 v3.0.0 的改动（v3.0.1）

- **填空 UEditor 兼容**：新增 `getUEditor` / `getBlankFields` / `readBlankField`，不再按可见性丢弃隐藏的 UEditor `textarea`，填空题不会被误判为简答题；`fillBlanks` 优先走 UEditor `setContent` + `sync` 并校验，失败时回退原生 textarea。
- **简答题写入修复**：`setNativeValue` 改为按 `tagName` 与元素所属 window 的原型选择 setter，修复跨 iframe realm 的 `TypeError: Illegal invocation`；`getUEditor` 递归遍历各 iframe 主世界窗口收集 `UE`；`fillSubjective` 分阶段写入、逐步校验并给出失败阶段信息。
- **跨 realm 兼容**：`isVisible` 使用元素所属 window 的 `getComputedStyle`；`fillContentEditable` 等处不再使用不可靠的 `instanceof`。
- **新增「重置未答」**：`onResetClick` 等一组方法，支持清空选项、隐藏答案域、填空 / 简答内容与答题卡标记后重新作答。
- **清理残留悬浮工具栏**：新增 `sanitizeFloatingEditorToolbars`，隐藏 `#edui_fixedlayer` 中属于 0×0 隐藏编辑器的孤立工具栏，并在启动后定时 / 滚动时维护。
- 控制面板按钮样式调整（换行与宽度）以适配新增按钮。

## 开发

无构建步骤，直接编辑 `scripts/` 下的单文件用户脚本即可。修改后请做语法检查：

```powershell
node --check "scripts/学习通 AI 助手（DeepSeek 自动答题）.user.js"
```

更完整的仓库约定、已知陷阱与提交规则见 [AGENT.md](AGENT.md)。

## 免责声明

本项目仅供学习脚本编写与浏览器自动化技术交流，请遵守所在学校与学习通平台的使用规定，因使用本脚本产生的任何后果由使用者自行承担。

## 许可协议

本项目采用 [MIT License](LICENSE) 开源。上游脚本同样标注 `@license MIT`。
