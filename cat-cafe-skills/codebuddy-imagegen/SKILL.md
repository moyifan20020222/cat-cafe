---
name: codebuddy-imagegen
description: >
  通过 CodeBuddy CLI 的 ImageGen 工具生成图片文件。Use when: 用户明确要求用 CodeBuddy / CodeBuddy CLI 生图，或当前 Agent 没有原生 image generation 能力且本机已登录 CodeBuddy。
  Not for: 需要可编辑 SVG / HTML / PPT 元素的交付、已有图片的展示、CodeBuddy CLI 尚未安装或未登录。
  Output: 经文件签名校验的本地图片路径 + 调用收据；不自动发布到聊天。
---

# CodeBuddy ImageGen CLI

## 价值与边界

这个 Skill 把 CodeBuddy 内置的 `ImageGen` 工具作为独立 CLI 能力调用，不注册 Agent、猫猫或聊天路由。脚本将工具白名单限制为 `ImageGen`，屏蔽继承的 MCP 配置和 hooks，并关闭会话持久化。调用结束后检查退出码、JSON 响应和真实图片文件签名，再将图像和耗时收据写入指定目录。

用户需要先在自己的环境安装并登录 CodeBuddy CLI。Skill 不读取或改写 CodeBuddy 的运行配置，也不替用户登录。

## 使用方法

在项目根目录执行：

```powershell
node cat-cafe-skills/codebuddy-imagegen/scripts/generate.mjs --prompt "水彩风格的猫咖全景图" --output-dir "generated-images"
```

如需指定会话模型，可增加 `--model <model-id>`；如需指定文字生图模型，使用 CodeBuddy CLI 提供的 `--text-to-image-model <model-id>`。运行前确认 `codebuddy --version` 可用且 CLI 已完成登录。每次调用只运行一次；失败时保留错误原因，不自动重试，以免重复消耗生成额度。

脚本 JSON 输出中的 `images[].path` 是图片文件路径，`receiptPath` 指向本次调用收据。图片以文件签名识别 PNG、JPEG、WebP 或 GIF，不会因模型只返回“已生成”文本或伪造扩展名而报告成功。

收据中的 cli.durationMs 是 CLI 调用耗时，durationMs 是总耗时。除文件头外，还会检查图片尺寸和容器边界；单文件上限 10 MB。

如 CLI 报错或产物检查失败，返回 ok:false 和退出码 1，收据记录错误摘要 errorSummary、CLI 退出码与恢复目录 recoveryDir。即使 CLI 最后报错，也会保留已经写出的图片；先检查原产物及错误，再决定是否重试。

## 发布与后续使用

CodeBuddy CLI 的图片产物不在当前 F172 自动扫描器的 provider 范围内，因此本 Skill 只写入本地文件。要在聊天中展示图片，继续使用 `rich-messaging` 的图片发布流程；需要把图片交给项目交付物时，将 `images[].path` 作为后续步骤的输入。

## 常见失败

| 结果 | 含义 | 下一步 |
|---|---|---|
| `cli_unavailable` | 找不到 CodeBuddy CLI | 安装 CLI 后重试 |
| `cli_error` / `timeout` | CLI 返回错误或超时 | 检查登录状态和 CLI 错误输出，再由用户决定是否重新生成 |
| `invalid_json` | CLI 未按 JSON 模式返回有效结果 | 检查已安装的 CodeBuddy CLI 版本是否支持本 Skill 使用的参数 |
| `no_image` | CLI 没有生成可识别的图片文件 | 检查 `ImageGen` 是否成功将图片保存到工作目录 |

## 和相邻能力的区别

- `image-generation` 负责图片生成任务的总路由；本 Skill 只负责指定 CodeBuddy CLI 的执行路径。
- `rich-messaging` 负责将本地图片发布到聊天并创建图片富块；本 Skill 不会静默上传文件。
- 需要可编辑的矢量图或页面结构时，使用相应设计 / 文档管线，不把栅格图当作可编辑交付物。
