# AI 安全术语速查

> ⚠️ **规范源已迁移为 `glossary.json`**（同一目录）：`daily-brief.mjs` 优先读 JSON，本 `.md` 仅作人类可读副本。
> 要增删术语，请改 `glossary.json` 或交互板「知识库」页。JSON 每条含 `term / definition / category / aliases`，
> digest 的 HTML 版会把命中词做成可点开的**名词片卡**（类似飞书下划线词）。

## CVE
通用漏洞披露（Common Vulnerabilities and Exposures）：给每个公开已知漏洞分配的唯一编号（如 CVE-2026-1234），是漏洞的全球身份证。

## CVSS
通用漏洞评分系统（Common Vulnerability Scoring System）：用 0–10 分量化漏洞严重程度，并映射为 Critical / High / Medium / Low。本项目进一步映射为中文危险等级：严重 / 高危 / 中危 / 低危。

## KEV
已知被利用漏洞目录（Known Exploited Vulnerabilities，由 CISA 维护）：收录已被证实在现实中被攻击者利用的漏洞。命中 KEV 的漏洞优先级最高（至少按高危处理），应尽快修补。

## EPSS
漏洞利用预测评分系统（Exploit Prediction Scoring System）：预测某漏洞在未来 30 天内被利用的概率（0–1）。与 CVSS 不同，它衡量『会不会被拿来打』而非『有多严重』。

## prompt injection
提示词注入：通过精心构造的输入诱导 LLM 忽略原指令、执行攻击者意图。是 LLM 应用最典型的安全风险之一。

## jailbreak
越狱：绕过模型内置的安全对齐与内容策略，使其输出本应被拒绝的内容或执行受限操作。

## RCE
远程代码执行（Remote Code Execution）：攻击者可在目标系统上远程运行任意代码，通常属于高危/严重级漏洞。

## SSRF
服务端请求伪造（Server-Side Request Forgery）：诱导服务端向内部或第三方发起非预期请求，常用来探测内网或访问云元数据（如 IMDS）凭证。

## XSS
跨站脚本（Cross-Site Scripting）：在网页中注入恶意脚本，劫持用户会话或窃取信息。

## RAG
检索增强生成（Retrieval-Augmented Generation）：让模型在回答前先检索外部知识库。风险点在于检索源被投毒或返回被篡改内容。

## 供应链攻击
Supply chain attack：在依赖的包、镜像、构建流程中植入恶意代码（如 typosquatting 抢注同名包、在依赖中夹带后门）。本项目 dependency-vet skill 专门防御此类风险。

## zero-day
零日漏洞：厂商尚未发布补丁、攻击者已在实际利用的漏洞。发现即高危，留给防御方的窗口极短。

## 数据投毒
Data poisoning：在训练/微调数据或检索语料中植入恶意样本，使模型行为在特定条件下被操控。

## 模型提取
Model extraction：通过大量查询逼近并复刻他人模型的参数或能力，涉及知识产权与隐私泄露。
