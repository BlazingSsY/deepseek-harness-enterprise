# 测试计划 —— client-ui（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~client-ui-T3~~ …`），下面写原因。

## 不变约束

最多 10 条。每条复述一行需求，写上它的编号。验收标准写在那一行上，这里只是随时看得到的副本。之后的测试计划和技术方案，开头原样照抄这一段。超出 10 条的约束照样有效，靠的是各自那一行。

1. R13：上游模型 key 只保存在内网服务器上，任何返回给客户端的响应、安装包和客户端本地文件里都不出现（PRD §5.3）
2. R11：网关只受理同时带有合法用户令牌和内置 key 的请求，只带内置 key 的请求一律拒绝（PRD §5.3、§11）
3. R23：客户端不把密码写入磁盘或日志，本机只保存刷新令牌（PRD §5.2、§11）
4. R15：用户只能看到和使用可见范围内的模型，越权请求被后台拒绝（PRD §5.2、§5.5；Q3）
5. R33：仓库中提交的文件不含真实的认证地址、网关地址和内置 key（PRD §5.3）
6. R34：用户界面不显示、不要求填写网关地址和 key（PRD §5.3）
7. R61：全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址（PRD §5.1）
8. R74：发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，任何途径都选不到它（PRD §6.1；Q36）
9. R83：被系统策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了（PRD §6.2）
10. R100：一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开（PRD §1.3）

## 范围

只覆盖 R87：被系统策略锁定的设置在界面上只读，并标"由管理员配置"。R87 属于第二批（Q43），T1–T15 随第二批实现。锁定本身由谁判定、哪些字段被锁由 app-boot 的系统策略决定（R80–R85），这里只测界面读到锁定信息后的表现。

## 入口：设置描述返回锁定字段

`settingsController.describe` 在每个字段上带出"被策略锁定"标记，设置写入接口对锁定字段返回错误。代码：`packages/api/settings-controller/src/index.ts:98`（写入 `:116,133,152`）

### client-ui-T1 正常：锁定字段带锁定标记

- 类型：正常
- 需求：R87
- 优先级：P0
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 系统策略锁定 `permission-presets.default`
- 当 客户端调用 `settingsController.describe`
- 那么 该字段标记为锁定、原因是系统策略；未锁定字段没有标记

### client-ui-T2 边界：策略为空时没有任何锁定标记

- 类型：边界
- 需求：R87
- 优先级：P1
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 系统策略文件存在但不锁任何字段
- 当 调用 `describe`
- 那么 所有字段都没有锁定标记，返回内容与改动前一致

### client-ui-T3 出错：绕过界面直接写锁定字段被拒

- 类型：出错
- 需求：R87
- 优先级：P0
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 `permission-presets.default` 被锁定
- 当 客户端直接调用 `settingsController.mutate` 改这个字段
- 那么 写入被拒，错误说明字段由管理员配置；设置文档没有变化

### client-ui-T4 重复请求：重复读取锁定信息结果一致

- 类型：重复请求
- 需求：R87
- 优先级：P2
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 同一锁定策略
- 当 连续调用两次 `describe`
- 那么 两次返回的锁定标记完全相同，没有产生写入

### client-ui-T5 并发：一次写锁定字段与一次写普通字段同时到达

- 类型：并发
- 需求：R87
- 优先级：P1
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`）
- 给定 `permission-presets.default` 被锁定，`shell` 某普通字段未锁
- 当 两个写入请求同时到达
- 那么 普通字段写入成功一次；锁定字段被拒；设置文档只变了普通字段

## 入口：设置页面显示只读与"由管理员配置"

各设置页的表单通过 `ctx.configForms` 读到锁定标记后，由平台白名单组件包 `@deepseek-ai/dsh-client-ui-primitives` 的 `SettingsForm` / `SettingsValueField` / `AdminLockedBadge` 把控件设为只读，并在旁边显示"由管理员配置"（文案经类型化 i18n 字典）。代码：`packages/client/ui-primitives/src/settings-form/*`、`packages/client/ui-primitives/src/AdminLockedBadge.tsx`、`packages/client/ui-settings/src/client/config-form.ts` 及各 `packages/client/ui-settings-*` 页面

### client-ui-T6 正常：锁定字段只读并显示标签

- 类型：正常
- 需求：R87
- 优先级：P0
- 怎么验：单测（`packages/client/ui-settings/tests`，设置表单组件测试）
- 给定 `describe` 返回某字段被锁定
- 当 打开该设置页
- 那么 控件不可编辑，旁边显示"由管理员配置"；其他字段照常可编辑

### client-ui-T7 边界：整节字段都被锁定

- 类型：边界
- 需求：R87
- 优先级：P2
- 怎么验：单测（`packages/client/ui-settings/tests`，设置表单组件测试）
- 给定 某设置节的全部字段被锁定
- 当 打开该节
- 那么 所有控件只读，每个字段都显示"由管理员配置"，保存按钮不可用

### client-ui-T8 出错：锁定字段写入失败时提示

- 类型：出错
- 需求：R87
- 优先级：P1
- 怎么验：单测（`packages/client/ui-settings/tests`，设置表单组件测试）
- 给定 界面打开后策略才把字段锁定（界面仍显示可编辑）
- 当 用户修改并保存
- 那么 显示"由管理员配置"的错误提示，控件回到服务端的值

### client-ui-T9 重复请求：多次点击只读控件不发请求

- 类型：重复请求
- 需求：R87
- 优先级：P2
- 怎么验：单测（`packages/client/ui-settings/tests`，设置表单组件测试）
- 给定 字段已锁定
- 当 用户连续点击该控件三次
- 那么 不发出任何写入请求，界面不变

### client-ui-T10 并发：策略变化后界面刷新

- 类型：并发
- 需求：R87
- 优先级：P2
- 怎么验：单测（`packages/client/ui-settings/tests`，设置表单组件测试）
- 给定 设置页已打开
- 当 收到 `settings/document-updated`，同时用户在编辑另一个未锁字段
- 那么 锁定状态按新结果刷新，正在编辑的未锁字段内容保留

## 入口：权限预设选择器与插件列表的锁定显示

权限预设选择器和插件列表读到锁定（插件为 `readOnlyReason`）时禁用操作并显示"由管理员配置"。代码：`packages/boot/plugin-manager/src/index.ts:465-477`；`packages/client/ui-permission-presets/src/client/presentation.ts:4`

### client-ui-T11 正常：锁定的权限预设不能切换

- 类型：正常
- 需求：R87
- 优先级：P0
- 怎么验：单测（`packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`）
- 给定 权限预设被策略锁定为默认预设
- 当 打开权限预设选择器
- 那么 选择器禁用，显示"由管理员配置"

### client-ui-T12 边界：插件因策略锁定只读

- 类型：边界
- 需求：R87
- 优先级：P1
- 怎么验：单测（`packages/client/ui-plugin-manager/tests/components.client.spec.tsx`）
- 给定 `listPlugins` 返回某插件 `readOnlyReason` 为策略锁定
- 当 打开插件列表
- 那么 该插件的启用开关和卸载按钮不可用，显示"由管理员配置"；原有其他只读原因的文案不变

### client-ui-T13 出错：未知只读原因的兜底文案

- 类型：出错
- 需求：R87
- 优先级：P2
- 怎么验：单测（`packages/client/ui-plugin-manager/tests/components.client.spec.tsx`）
- 给定 `readOnlyReason` 是界面不认识的值
- 当 打开插件列表
- 那么 操作不可用，显示通用只读说明，不报错

### client-ui-T14 重复请求：重复打开选择器结果一致

- 类型：重复请求
- 需求：R87
- 优先级：P3
- 怎么验：单测（`packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`）
- 给定 权限预设被锁定
- 当 关闭再打开选择器两次
- 那么 两次都是禁用状态，不发出切换请求

### client-ui-T15 并发：预设锁定与用户切换同时发生

- 类型：并发
- 需求：R87
- 优先级：P2
- 怎么验：单测（`packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`）
- 给定 用户正在切换预设
- 当 策略同时把权限预设锁定
- 那么 切换被服务端拒绝，选择器显示锁定后的预设并标"由管理员配置"

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `SettingsController.describe` 的调用方：各设置页（`packages/client/ui-settings-*`） | 返回多了锁定标记 | `packages/api/settings-controller/tests/settings-controller.host.spec.ts` |
| `listPlugins` 的 `readOnlyReason`（`packages/boot/plugin-manager/src/index.ts:465-477`） | 多一种只读原因 | `packages/boot/plugin-manager/tests/manager.spec.ts`、`packages/client/ui-plugin-manager/tests/components.client.spec.tsx`、`packages/client/ui-plugin-manager/tests/manager-store.client.spec.ts` |
| 权限预设展示（`packages/client/ui-permission-presets/src/client/presentation.ts:4`） | 增加锁定状态 | `packages/client/ui-permission-presets/tests/permission-select.client.spec.tsx`、`packages/client/ui-permission-presets/tests/settings-store.client.spec.ts` |
