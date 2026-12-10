# 测试计划 —— model-access（DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期））

编号只往后加，不重排、不回收。不要的用例，把标题里的编号划掉（例如 `### ~~model-access-T3~~ …`），下面写原因。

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

只写这次新增或改动的入口：首次登录不预设模型（Q49）、按用户记住所选模型、所选模型下线后清空选择、切换用户后的模型目录、模型选择器的刷新与空状态、设置模型页只读。本模块的需求 R28、R34、R40、R43、R49、R50、R51、R52、R54 都属于第一批（核心闭环，见 `requirements.md` 交付批次）；本文件没有第二批用例。模型列表的拉取、定时、退避、上次成功列表和请求凭据由 `intranet-gateway` 测试计划覆盖；网关路由 `GET {gatewayBase}/v1/models`、`POST {gatewayBase}/v1/chat/completions` 的服务端行为由 `enterprise-server` 测试计划覆盖。

## 入口：session.initializeDefaultModel（首次登录不预设模型）

`ui-settings-account` 登录成功后不再调用 `session.initializeDefaultModel`（对齐 `account-D5`），Host 侧保留该 Remote 签名为幂等空操作；用户从未选过时不选中任何模型，由用户自己选。不再写死 `deepseek-account`，base 组合也不再写死 `deepseek-official`/`deepseek-flash`；后台没有默认模型，安装包不内嵌默认模型（Q49）；已保存但下线的选择由 Host `session-controller` 监听 `llm/models-updated` 统一清空并经 `ModelCatalog.clearedSelection` 透出。代码：`packages/api/session-controller/src/index.ts:322-334`；原调用方 `packages/client/ui-settings-account/src/client/index.ts:160-168`（由 `account-D5`/`S32` 移除调用）

### model-access-T1 正常：首次登录不选中任何模型，选过之后按选择开聊

- 类型：正常
- 需求：R50
- 优先级：P0
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 用户 U1 可见模型 A、B，U1 从未选过模型
- 当 U1 首次登录后客户端调用 `session.initializeDefaultModel`，随后在未选模型时发消息，再选 B 后发消息
- 那么 初始化后 `agentDefaultModel.currentSelection()` 为空，没有写入任何选择（也没有 `deepseek-account`）；未选模型时发消息被拒绝并提示先选择模型，不发往网关；选 B 后消息发往 `intranet-gateway` 的 B

### model-access-T2 边界：只有一个可见模型时也不自动选中，组合配置里没有写死的模型

- 类型：边界
- 需求：R50
- 优先级：P1
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`；`packages/bundle/base/tests/base.spec.ts` 新增对 `cordis.patch.yml` 的断言）
- 给定 情形一：U1 只可见模型 A；情形二：加载 base 组合生效的 `agent-default-model` 配置
- 当 情形一调用 `session.initializeDefaultModel`；情形二读取配置
- 那么 情形一选择仍为空，模型选择器列出 A 并提示选择；情形二配置中没有 `provider`、`model`，不出现 `deepseek-official`、`deepseek-flash`、`deepseek-r1`、`deepseek-v3`

### model-access-T3 出错：从未拉取成功时不报错、不写入兜底模型

- 类型：出错
- 需求：R50、R49
- 优先级：P1
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 从未拉取成功，U1 从未选过模型
- 当 调用 `session.initializeDefaultModel`
- 那么 调用成功返回；`agentDefaultModel.currentSelection()` 仍为空；模型选择器显示无法连接的空状态；不选中任何写死的兜底模型

### model-access-T4 重复请求：用户已经选过模型时再次初始化恢复原选择

- 类型：重复请求
- 需求：R50、R51
- 优先级：P1
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 U1 已选 A，A 仍可见
- 当 客户端重启后再次调用 `session.initializeDefaultModel`
- 那么 当前选择仍是 A；初始化没有写入新的选择

### model-access-T5 并发：两个窗口同时初始化都不写入选择

- 类型：并发
- 需求：R50
- 优先级：P2
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 U1 首次登录、从未选过模型，两个客户端窗口连在同一个 Host
- 当 两个窗口同时调用 `session.initializeDefaultModel`，随后一个窗口选 B
- 那么 两次初始化都成功且都不写入选择；选 B 后两个窗口显示的选择都是 B

### model-access-T6 正常：全新安装登录后无需配置即可用自己的模型对话

- 类型：正常
- 需求：R40、R34
- 优先级：P0
- 怎么验：测试环境（Kylin机器安装 DEB，连接测试后台）
- 给定 全新安装的客户端，后台给 U1 开放模型 A
- 当 U1 登录后在模型选择器里选 A 并发送一条消息
- 那么 模型选择器只出现 U1 的模型，选之前没有选中任何模型；收到模型回复；整个过程没有出现填写网关地址、key 或模型的界面

## 入口：session.selectModel 与 agentDefaultModel（按用户记住所选模型）

所选模型按用户保存，不再写进共用的 profile 配置；`agent-default-model` 的 `provider`、`model` 不再必填。代码：`packages/api/session-controller/src/commands.ts:149-176`；`packages/core/agent-default-model/src/index.ts:67,82-95`

### model-access-T7 正常：两个用户各自记住自己的选择

- 类型：正常
- 需求：R51
- 优先级：P0
- 怎么验：单测（`packages/core/agent-default-model/tests/agent-default-model.spec.ts`）
- 给定 U1 选了 B，退出后 U2 登录选了 A
- 当 U2 退出、U1 再登录并打开新会话
- 那么 U1 新会话默认是 B；U2 再登录时默认是 A

### model-access-T8 边界：记住的模型已不在新列表里时清空选择

- 类型：边界
- 需求：R51、R50
- 优先级：P1
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 U1 上次选了 B，B 已对 U1 不可见，列表只剩 A
- 当 U1 登录后打开新会话
- 那么 没有选中任何模型，提示"B 已不可用，请重新选择模型"；记住的选择被清除，不自动改成 A

### model-access-T9 出错：保存选择失败不影响当前会话

- 类型：出错
- 需求：R51
- 优先级：P2
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 U1 当前会话用 A，按用户保存选择的存储写入失败
- 当 U1 在选择器里改选 B
- 那么 当前会话改用 B；Host 日志记录保存失败；下次登录没有选中模型并提示选择，不崩溃

### model-access-T10 重复请求：连续两次选同一个模型保持幂等一致

- 类型：重复请求
- 需求：R51
- 优先级：P2
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 U1 当前选择是 A
- 当 连续两次调用 `session.selectModel` 选 B
- 那么 两次调用均成功且无报错，持久化与重新登录恢复的选择稳定为 B

### model-access-T11 并发：同时改选两个不同模型时最后一次生效

- 类型：并发
- 需求：R51
- 优先级：P2
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 U1 当前选择是 A
- 当 两个窗口同时调用 `session.selectModel`，一个选 B，一个选 C，C 的请求后到
- 那么 保存的选择是 C；不会出现 provider 来自一个请求、model 来自另一个请求的混合结果

## 入口：所选模型下线后清空选择

刷新后若当前所选模型已不在列表里，清空选择并提示用户重新选择，不自动改选其他模型；发消息时遇到 `session/model-unavailable` 也走同一处理（Q49）。代码：`packages/api/session-controller/src/commands.ts:170-175,355-356`；客户端 `packages/client/ui-model-selection/src/client/catalog.ts:96-98`

### model-access-T12 正常：所选模型下线后清空选择并提示重选

- 类型：正常
- 需求：R52
- 优先级：P0
- 怎么验：单测（`packages/client/ui-model-selection/tests/catalog.client.spec.ts`）
- 给定 U1 选中 B，列表还有 A
- 当 管理员下线 B，客户端刷新模型列表
- 那么 不再选中任何模型；界面提示"B 已不可用，请重新选择模型"；U1 选 A 后可正常发消息

### model-access-T13 边界：下线的模型重新上线前用户未重选，选择保持为空

- 类型：边界
- 需求：R52
- 优先级：P1
- 怎么验：单测（`packages/client/ui-model-selection/tests/catalog.client.spec.ts`）
- 给定 U1 选中 B，B 下线后选择已清空，U1 没有重选
- 当 管理员重新上线 B 并刷新
- 那么 选择仍为空，不自动恢复为 B，也不改选其他模型；模型选择器列出 B 供选择

### model-access-T14 出错：下线后网关返回空列表时不改选，展示暂无可用模型

- 类型：出错
- 需求：R52
- 优先级：P1
- 怎么验：单测（`packages/client/ui-model-selection/tests/model-select.client.spec.tsx`）
- 给定 U1 只有模型 B 且选中 B
- 当 B 下线并刷新，网关正常返回 `200 { "data": [] }`（`catalogStatus === 'ok'`）
- 那么 不选中任何模型；提示"B 已不可用，请重新选择模型"且列表显示"暂无可用模型"（不误报网关断连）；发送消息返回 `session/model-unavailable`，不发往网关

### model-access-T15 重复请求：同一次下线触发多次刷新只提示一次

- 类型：重复请求
- 需求：R52
- 优先级：P2
- 怎么验：单测（`packages/client/ui-model-selection/tests/catalog.client.spec.ts`）
- 给定 U1 选中 B，B 已下线
- 当 定时刷新和手动刷新先后各返回一次不含 B 的列表
- 那么 选择只清空一次；"B 已不可用"只提示一次

### model-access-T16 并发：两个窗口同时发现下线只清空一次

- 类型：并发
- 需求：R52
- 优先级：P2
- 怎么验：单测（`packages/api/session-controller/tests/session-models.host.spec.ts`）
- 给定 两个窗口都在用 B，B 已下线
- 当 两个窗口同时收到 `llm/models-updated` 并处理下线
- 那么 保存的选择只清除一次，两个窗口都显示未选中模型并提示重选

## 入口：切换用户后的模型目录

退出或换账号登录时清空上一位用户的模型目录，只显示新用户可见的模型；各用户保存的模型选择在退出后保持不变，同一用户再登录时恢复（Q44、R51）。代码：新增（`dsh-llm-intranet-sync` 订阅账号切换事件）；客户端读取 `session.modelCatalog`（`packages/api/session-controller/src/index.ts:340-342`）

### model-access-T17 正常：换账号后只看到新用户的模型

- 类型：正常
- 需求：R28、R15
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 可见模型 A，U2 可见模型 B
- 当 U1 退出后 U2 登录
- 那么 `session.modelCatalog` 只含 B，不含 A；选择器不显示 A

### model-access-T18 边界：新用户没有可见模型时目录为空

- 类型：边界
- 需求：R28
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 可见 A，U2 没有任何可见模型
- 当 U1 退出后 U2 登录
- 那么 目录为空；不显示 U1 的 A，也不显示 U1 的上次成功列表

### model-access-T19 出错：新用户拉取失败时不沿用上一位用户的列表

- 类型：出错
- 需求：R28、R48
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 上次成功列表是 A，U2 从未拉取成功
- 当 U1 退出后 U2 登录时网关不可用
- 那么 目录为空并显示"无法连接模型服务"；不出现 A

### model-access-T20 重复请求：同一用户退出后重新登录，目录不重复、选择不变

- 类型：重复请求
- 需求：R28、R51
- 优先级：P1
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`；`packages/api/session-controller/tests/session-models.host.spec.ts` 新增 `buildModelCatalog` 断言，Q44）
- 给定 U1 可见 A、B，已选 B
- 当 U1 退出，检查 `session.modelCatalog` 和 U1 保存的选择；再次以 U1 登录
- 那么 退出后目录为空，U1 保存的选择仍是 B；再登录后目录是 A、B 各一项，没有重复，选中的仍是 B，不需要重新选

### model-access-T21 并发：切换用户时上一位用户的拉取晚到被丢弃

- 类型：并发
- 需求：R28、R15
- 优先级：P0
- 怎么验：单测（`packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts`）
- 给定 U1 的拉取请求已发出但未返回
- 当 U1 退出、U2 登录，随后 U1 的响应（含 A）才到达
- 那么 U1 的响应被丢弃；目录只含 U2 的模型

## 入口：模型选择器（刷新按钮与"无法连接模型服务"空状态）

选择器新增手动刷新；从未拉取成功时显示"无法连接模型服务"、重试按钮和进入"设置 → 内网诊断"的入口；provider 排序加入 `intranet-gateway`。代码：`packages/client/ui-model-selection/src/client/ModelSelect.tsx:610-611`；`packages/client/ui-model-selection/src/client/locales.ts:34`；`packages/client/ui-model-selection/src/client/provider-order.ts:8-11`；刷新按钮新增

### model-access-T22 正常：手动刷新后立即看到新增模型

- 类型：正常
- 需求：R43
- 优先级：P0
- 怎么验：单测（`packages/client/ui-model-selection/tests/model-select.client.spec.tsx`）
- 给定 选择器显示 A，管理员刚给 U1 开放 B
- 当 U1 点击选择器的刷新按钮
- 那么 调用一次 Host 刷新 Remote；列表显示 A、B

### model-access-T23 边界：从未拉取成功时显示连接提示、重试和诊断入口

- 类型：边界
- 需求：R49
- 优先级：P0
- 怎么验：单测（`packages/client/ui-model-selection/tests/model-select.client.spec.tsx`）
- 给定 首次登录时网关不可用，本机没有该用户的上次成功列表
- 当 打开模型选择器
- 那么 显示"无法连接模型服务"、重试按钮和诊断入口；列表中没有 `deepseek-r1`、`deepseek-v3`；点诊断入口打开设置 id `intranet`

### model-access-T24 出错：点重试仍失败时保持提示，不显示网关地址

- 类型：出错
- 需求：R49、R34
- 优先级：P0
- 怎么验：单测（`packages/client/ui-model-selection/tests/model-select.client.spec.tsx`）
- 给定 选择器显示"无法连接模型服务"，网关仍不可用
- 当 点击重试
- 那么 仍显示该提示和重试按钮；提示文本和元素属性中不出现网关地址和内置 key

### model-access-T25 重复请求：刷新进行中再次点击不发第二个请求

- 类型：重复请求
- 需求：R43
- 优先级：P2
- 怎么验：单测（`packages/client/ui-model-selection/tests/model-select.client.spec.tsx`）
- 给定 刷新请求已发出未返回
- 当 U1 再次点击刷新按钮
- 那么 按钮处于进行中状态；Host 刷新 Remote 只被调用一次

### model-access-T26 并发：刷新返回时恰好收到 `llm/models-updated` 只更新一次

- 类型：并发
- 需求：R43
- 优先级：P2
- 怎么验：单测（`packages/client/ui-model-selection/tests/catalog.client.spec.ts`）
- 给定 手动刷新与定时拉取在同一时刻完成
- 当 客户端同时收到刷新结果和 `llm/models-updated`
- 那么 列表结果一致，选择器只重绘一次最终列表，选择不跳动

### model-access-T27 正常：内网模型排在选择器的 provider 列表中

- 类型：正常
- 需求：R40
- 优先级：P1
- 怎么验：单测（`packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts`）
- 给定 发布组合只挂载企业内网 `intranet` provider
- 当 打开模型选择器
- 那么 显示 `intranet` 分组及其模型；不显示 DeepSeek 账号、官方 key 的登录入口

## 入口：设置 → 模型页只读

移除"添加模型""填写 API key"、编辑模型列表等入口，模型页只读展示当前可用模型，不显示网关地址和 key。代码：`packages/client/ui-settings-models/src/client/index.ts:136-158`；`packages/client/ui-settings-models/src/client/ModelsSection.tsx:580-592,674`；`packages/client/ui-settings-models/src/client/ProviderEditor.tsx:425,528`

### model-access-T28 正常：模型页没有新增 provider、填写 key、编辑模型的入口

- 类型：正常
- 需求：R54、R34
- 优先级：P0
- 怎么验：单测（`packages/client/ui-settings-models/tests/components.client.spec.tsx`）
- 给定 U1 已登录，可见 A、B
- 当 打开设置的模型页
- 那么 只读展示 A、B；没有"添加模型"按钮、API key 输入框、模型列表编辑器；页面不出现网关地址和内置 key

### model-access-T29 边界：没有可用模型时模型页也不出现手动配置入口

- 类型：边界
- 需求：R54、R49
- 优先级：P1
- 怎么验：单测（`packages/client/ui-settings-models/tests/components.client.spec.tsx`）
- 给定 从未拉取成功，目录为空
- 当 打开设置的模型页和首次引导
- 那么 显示"无法连接模型服务"和诊断入口；不弹出 provider 表单或 key 输入框

### model-access-T30 出错：绕过界面直接写 provider 配置被拒绝

- 类型：出错
- 需求：R54、R34
- 优先级：P1
- 怎么验：单测（`packages/api/settings-controller/tests/settings-controller.host.spec.ts`、`packages/api/settings-controller/tests/credentials-controller.host.spec.ts`、`packages/client/ui-settings-models/tests/apply.client.spec.ts`）
- 给定 发布组合下的企业模式（注入 `enterpriseConfig`）
- 当 客户端直接调用 `remote.credentials.set` 或 `remote.settings.mutate` 写入 `llm-intranet-sync`/`intranet-gateway`/`llm-pi-ai`（自定义 provider、`baseUrl`、`apiKey`）
- 那么 请求被 `SettingsController`/`CredentialsController` 拒绝，配置和凭据不变；模型页界面不提供触发这类写入的控件

### model-access-T31 重复请求：反复打开模型页不触发重复拉取

- 类型：重复请求
- 需求：R54
- 优先级：P3
- 怎么验：单测（`packages/client/ui-settings-models/tests/store.client.spec.ts`）
- 给定 U1 已登录
- 当 连续三次打开、关闭模型页
- 那么 模型页读取已有目录，不调用 `remote.llm.discoverModels`

### model-access-T32 并发：模型页打开时列表更新

- 类型：并发
- 需求：R54
- 优先级：P3
- 怎么验：单测（`packages/client/ui-settings-models/tests/store.client.spec.ts`）
- 不跑：只读页面没有写操作，不存在两次写入争用；列表更新显示已由 model-access-T26 覆盖
- 给定 模型页打开
- 当 同时收到 `llm/models-updated`
- 那么 页面显示更新后的列表，仍无编辑入口

## 受影响的老代码

| 代码 | 为什么受影响 | 覆盖它的现有测试 |
|---|---|---|
| `defaultSelection`（`packages/api/session-controller/src/catalog.ts:22`） | 读 `agentDefaultModel.currentSelection()`，选择改为按用户保存 | `packages/api/session-controller/tests/session-models.host.spec.ts` |
| fork 子会话取模型（`packages/api/session-controller/src/commands.ts:261`） | 子会话沿用 `currentSelection()`，选择来源改为按用户 | `packages/api/session-controller/tests/agent.host.spec.ts` |
| 登录后初始化默认模型（`packages/client/ui-settings-account/src/client/index.ts:160-168`） | `account-D5` 移除登录后的 `session.initializeDefaultModel` 调用，Host 侧保留该 Remote 为幂等空操作 | `packages/client/ui-settings-account/tests/initialization.client.spec.ts`（在 `S32` 同步更新断言不再调用） |
| liveshare 接口分级（`packages/experimental/liveshare/src/endpoint-classification.ts:102`） | 列出 `session/initializeDefaultModel` | `packages/experimental/liveshare/tests/endpoint-classification.spec.ts` |
| ACP 模型控制（`packages/acp/acp/src/model-control.ts:117`） | 调 `ctx.llm.listModels`，内网目录变为动态且按用户 | `packages/acp/acp/tests/model-control.spec.ts` |
| 子代理列模型（`packages/subagent/tool-subagent/src/list-models.ts:81`） | 调 `llm.listModels`，目录可能随用户切换变化 | `packages/subagent/tool-subagent/tests/list-models.spec.ts` |
| 翻译插件读模型元数据（`packages/experimental/translator/src/deepseek.ts:100`） | 调 `owner.llm.listModels` | `packages/experimental/translator/tests/deepseek.spec.ts` |
| provider 排序调用方（`packages/client/ui-model-selection/src/client/index.ts:31`） | `orderModelProviders` 加入 `intranet-gateway` | `packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts` |
| 压力脚本保存选择（`apps/web/stress-tests/reasoning-chunks.stress.ts:140`） | 调 `agentDefaultModel.saveSelection`，签名可能改为按用户 | `apps/web/stress-tests/reasoning-chunks.stress.ts`（自身） |
| base 组合的默认模型配置（`packages/bundle/base/cordis.patch.yml:90-94`） | 删除写死的 `deepseek-official`/`deepseek-flash`，`provider`、`model` 改为非必填（Q49） | `packages/bundle/base/tests/base.spec.ts`（新增断言，见 model-access-T2） |
