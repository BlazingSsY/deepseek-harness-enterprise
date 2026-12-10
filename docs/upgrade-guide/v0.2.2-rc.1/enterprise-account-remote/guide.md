---
kind: upgrade-guide
description: "Enterprise account Remote commands now use enterprise credentials and drop billing endpoints."
---

# Enterprise account Remote

English | [中文](guide.zh.md)

## Change

The `account` Remote namespace now uses enterprise sign-in. The state stream and command results use `EnterpriseAccountView`. `getProfile()` returns the cached `EnterpriseProfile` or `null`. The `getBalance`, `getUnnotifiedBonuses` and `ackBonusNotified` endpoints have been removed.

## Migration

1. For a custom Web bundle, mount `@deepseek-ai/dsh-identity-enterprise` with the application's enterprise configuration before using the account controller. The default Web bundle already mounts it.
2. Pass `{ username, password }` to `account.startSignIn` and handle `password-change-required` with `account.changePassword({ oldPassword, newPassword })`. Update the state subscriber to read `EnterpriseAccountView` and remove calls to the retired billing endpoints.
3. Sign in through the updated client and confirm that the state stream reaches `signed-in` and the Account page displays your enterprise profile.
