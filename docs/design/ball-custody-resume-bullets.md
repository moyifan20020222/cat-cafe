---
title: Ball Custody 设计点 · 简历可粘贴版本（两个项目）
summary: 把"持球(Ball Custody)中断-续跑"设计点整理为可粘贴到简历两个项目中的 bullet；项目 A 为 clowder-ai 多智能体运行时（设计贡献点），项目 B 为 LangGraph 工作流/评测项目（跨框架设计对比与取舍）。
---

# Ball Custody 设计点 · 简历可粘贴版本

> 说明：下面两段是同一设计点针对两个项目的不同写法。请确认这两个项目是否就是你要填的"两个简历项目"；若不是，告诉我准确项目名/简历文件路径，我直接插入。

## 项目 A：clowder-ai（多智能体运行时）— 作为设计贡献点

- **设计持球（Ball Custody）中断-续跑模型**：为 Agent-as-subprocess 运行时解决长耗时/外部信号等待问题。invocation 运行至终态后持久化 typed `AwaitState` 与不可变 `WaitContinuationCarrier`；外部信号（webhook/定时器）经 lifecycle 服务重新入队一个携带续跑载体的全新 invocation。相较 LangGraph 的节点图 checkpoint 重放，采用"终态 + 消息重放 + 续跑载体门控"的更粗粒度方案，保证调度器非阻塞、等待不占运行槽；以事件溯源日志为唯一责任真相，幂等集中在状态变更边界，规避快照失效与重复副作用。

## 项目 B：LangGraph 工作流 / 评测项目 — 作为跨框架设计对比与取舍

- **跨框架中断-恢复机制对比与取舍**：在另一 LangGraph 项目中，对比其节点图 checkpoint 与 clowder-ai 持球（hold-ball）模型的差异——LangGraph 用图状态快照重放实现细粒度断点恢复与节点级补偿；持球模型以事件溯源 `AwaitState` + carrier 门控换取调度非阻塞与无快照失效。明确两者在恢复粒度/复杂度/阻塞性的 trade-off，并在 LangGraph 子图中仅用节点图保证单工具 WorkFlow 与针对性工具/执行评测，未引入错误后的事务补偿。

## 简短版（一行，适合项目描述末尾的"技术亮点"）

- 设计持球(Ball Custody)中断-续跑模型：终态 + 续跑载体重放替代 LangGraph 节点图 checkpoint，调度非阻塞、幂等集中于状态变更边界。
