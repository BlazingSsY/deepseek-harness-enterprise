---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-llm-failure-server-code

[English](2026-12-11-llm-failure-server-code.md) | 中文

## 概述

为 LlmFailure（嵌入 assistant/attempt 与 assistant/message 流失败块、llm/retry 事件以及 turn/end 原因错误的规范化提供方或传输失败负载）新增可选的 serverCode 字符串（对齐自企业基线 v0.1.2 的 2026-12-11-llm-failure-server-code）。决策为 same-version：该属性是可选的，适配器未识别到结构化提供方错误码时不出现。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-llm-failure-server-code
baseline: false
changes:
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "95e9e36a6fb80ecd1bc916fb425a27bdfb689b46fabd79ae91e4bc375cbbbeb4"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "3c7411ec679768a8242a258312840fd04851f157ca61990164d482ec5039d288"
    decision: same-version
  - root: "event:llm/retry"
    previous: "2026-09-14-image-offload"
    after: "e3266602a4758a971fa2d4e350f5464430860ea20de0848b513709d9a74e70a2"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-09-16-session-format-v4"
    after: "56cc1f1469ca4ef499feb7278b6e0e4c2dcf06e22db1c1f7bd3a37402179bb61"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧读取器忽略这个未识别的可选属性并保留其外层失败记录：必需的 message 与机器路由 code 不变，回放、恢复截断与重试策略保持原义。新读取器对缺失的 serverCode 的处理与之前完全一致——即未识别到结构化提供方错误码——且部分失败记录携带该属性的混合日志仍然有效。事件判别式、必需属性与 Session 格式版本均不变。

<a id="verification"></a>
## 验证

自企业基线 v0.1.2（2026-12-11-llm-failure-server-code）迁入，并通过 scripts/persistence-changes.ts（--check）对照当前 0.2.1 持久化清单校验 schema 变更；本次仅做文档与 schema 登记，未重跑 vitest 测试套件。

<a id="dev-note"></a>
## 开发备注

无。
