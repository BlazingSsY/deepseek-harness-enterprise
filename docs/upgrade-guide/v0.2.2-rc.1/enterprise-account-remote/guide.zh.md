---
kind: upgrade-guide
description: "企业版账号 Remote 改用企业凭据并移除计费端点。"
---

# 企业版账号 Remote

[English](guide.md) | 中文

## 变更

`account` Remote 命名空间改用企业登录。状态流和命令结果使用 `EnterpriseAccountView`。`getProfile()` 返回缓存的 `EnterpriseProfile` 或 `null`。`getBalance`、`getUnnotifiedBonuses` 和 `ackBonusNotified` 端点已移除。

## 迁移

1. 自定义 Web 组合在使用账号控制器之前，需使用应用的企业配置挂载 `@deepseek-ai/dsh-identity-enterprise`。默认 Web 组合已挂载该服务。
2. 向 `account.startSignIn` 传入 `{ username, password }`，遇到 `password-change-required` 时调用 `account.changePassword({ oldPassword, newPassword })`。将状态订阅切换到 `EnterpriseAccountView`，并移除对已下线的计费端点的调用。
3. 从更新后的客户端登录，确认状态流进入 `signed-in`，并且账号页展示企业资料。
