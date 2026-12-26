# 需求清单 —— DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期）

- 来源：`docs/kylin/PRD-dsh-kylin-enterprise.md` v0.2.2（2026-11-16，下文写作"PRD"）；需求方 2026-11-18 的对话（下文写作"对话"）：统一登录方式由开发方选型，内网常驻后台负责用户管理和 API 模型管理，客户端内置 API key 并自动获取模型；一期不做插件和技能；用户字段为用户名、账户名、密码、公司、部门；管理员在后台配置和更新模型；内置网关地址由需求方在打包前配置；一期另纳入 PRD §5.1、§5.4、§6.1、§6.2、§6.4（2026-11-19 选定）
- 确认：需求方，2026-11-19，原话："3, Confirmed correct, yes"（同一条消息更正了 Q10 和 Q24，复述按更正后的内容确认）

## 复述

第一次确认时由 `clarify` 写，尽量用需求方自己的话，一项一行。

- 要做成什么：内网服务器上常驻一个后台服务，管理员在里面管理用户和模型；客户端装好后不用手动配置，用户名密码登录后自动拿到自己有权使用的模型（R1–R17、R20–R34、R40–R54、R102–R106）
- 给谁用：内网的普通用户（用客户端对话、调用工具）和管理员（在后台管理用户、模型和上游 key）
- 为什么现在做：客户端要在内网铺开，现在每台机器都要手动配置地址、key 和模型，上游 key 会落到每台客户端上
- 交付时间：2026-11-20（Q41）
- 怎样算成功：在一台麒麟机上零配置安装 DEB 和 AppImage，登录后看到授权模型，完成对话和工具调用，全程不访问公网（Q31）
- 硬约束：上游 key 只在后台，不返回给客户端；本机不保存密码；密码只经 HTTPS 提交；发布的组合拿不到 `danger-full-access`；锁定的策略用户改不了；升级前的会话照常打开（见"不变约束"）
- 这次不做：插件和技能管理、SSH 远端沙箱、安装路径和协议改名、SDK 改动、LDAP 对接、签发证书与内嵌 CA、随包 `bwrap`、更换图标、审计上报（见"这次不做"）

## 不变约束

以下约束是各模块的共同基线。技术方案引用本节，不再逐模块抄写；验收标准以需求表为准。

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

## 需求

| ID | 需求（一句话） | 来源 | 验收标准 | 优先级 | 功能模块 |
|---|---|---|---|---|---|
| R1 | 后台服务以 systemd 常驻方式运行在内网服务器上，服务器重启后自动恢复，数据不丢 | 对话；PRD §5.2；Q7 | 给定后台中已有用户和模型，当服务器重启后，那么服务自动启动，原有用户能登录、模型列表不变 | 必须 | `enterprise-server` |
| R2 | 管理员通过浏览器访问管理后台，只有管理员账号能登录后台 | PRD §5.2（管理后台） | 给定普通用户账号，当用它登录管理后台，那么被拒绝；管理员账号登录后能看到用户管理和模型管理 | 必须 | `enterprise-server` |
| R3 | 管理员可以创建用户，字段为用户名、账户名、密码、公司、部门 | 对话；PRD §5.2 | 给定管理员填写完整的五个字段创建用户，当该用户在客户端用用户名和密码登录，那么登录成功，客户端显示其账户名、公司、部门 | 必须 | `enterprise-server` |
| R4 | 管理员可以修改用户的公司、部门等资料和重置密码 | PRD §5.2 | 给定管理员重置某用户密码，当该用户用旧密码登录，那么失败；用新密码登录成功 | 必须 | `enterprise-server` |
| R5 | 管理员停用账号后，该用户已签发的令牌立即失效 | PRD §5.2、§5.5 验收 4 | 给定用户已登录，当管理员停用该账号，那么该用户下一次刷新令牌、拉取模型或推理请求都返回未授权 | 必须 | `enterprise-server` |
| R6 | 用户首次登录必须先修改密码 | PRD §5.2 | 给定管理员新建的用户首次登录，当提交初始密码，那么客户端要求设置新密码，改完前不能进入工作区 | 必须 | `enterprise-server` |
| R7 | 连续登录失败达到上限后锁定账号一段时间，上限和时长管理员可改，默认 5 次、15 分钟 | PRD §5.2、§11；Q6 | 给定默认设置，当连续输错 5 次密码，那么第 6 次即使密码正确也被拒绝并提示已锁定；15 分钟后可正常登录 | 必须 | `enterprise-server` |
| R8 | 登录接口用用户名和密码换取访问令牌、刷新令牌和用户信息 | PRD §5.2 接口表 | 输入正确的用户名和密码 → 返回访问令牌、刷新令牌、用户名、账户名、公司、部门；密码错误 → 返回未授权，不返回令牌 | 必须 | `enterprise-server` |
| R9 | 刷新接口用刷新令牌换取新访问令牌，同时轮换刷新令牌 | PRD §5.2 接口表 | 给定有效刷新令牌 A，当调用刷新，那么返回新访问令牌和新刷新令牌 B；再用 A 刷新被拒绝 | 必须 | `enterprise-server` |
| R10 | 退出接口吊销当前设备的刷新令牌 | PRD §5.2 接口表 | 给定同一用户在两台设备登录，当设备 1 退出，那么设备 1 的刷新令牌失效，设备 2 不受影响 | 必须 | `enterprise-server` |
| R11 | 网关只受理同时带有合法用户令牌和内置 key 的模型列表和推理请求 | PRD §5.2、§5.3 风险提示、§11 | 只带内置 key → 拒绝；只带用户令牌 → 拒绝；两者都合法 → 受理 | 必须 | `enterprise-server` |
| R12 | 管理员可以在后台新增、修改、下线模型，包括模型名、上游地址、上游 key、上下文长度、是否支持图片和推理 | 对话；PRD §5.3、§5.5 | 给定管理员新增模型 M，当有权限的用户刷新模型列表，那么列表中出现 M 及其能力信息；下线 M 后刷新，列表中不再有 M | 必须 | `enterprise-server` |
| R13 | 上游模型 key 只保存在服务器上，不出现在返回给客户端的任何响应里 | PRD §5.3 两把 key 表 | 给定模型配置了上游 key K，当客户端调用登录、刷新、模型列表、推理接口，那么所有响应中都不含 K | 必须 | `enterprise-server` |
| R14 | 管理员更换某模型的上游 key 后，客户端不重启、不重新登录，对话照常进行 | PRD §5.3、§5.5 验收 2 | 给定用户正在使用模型 M，当管理员把 M 的上游 key 换成新 key，那么用户下一次发消息照常得到回复 | 必须 | `enterprise-server` |
| R15 | 管理员为每个模型设定可见范围：全员、指定部门或指定用户 | PRD §5.2（分组、模型权限）、§5.5 验收 3；Q3 | 给定模型 B 的范围是部门 D1，当 D2 的用户 U 拉取模型列表，那么看不到 B；U 直接请求 B 的推理被拒绝；D1 的用户能看到并使用 B | 必须 | `enterprise-server` |
| R16 | 带用户令牌请求 `GET {gatewayBase}/v1/models` 时，只返回该用户有权使用的模型，并带上下文长度、是否支持图片和推理 | PRD §5.2 接口表、§5.5 模型能力信息 | 给定 U 被授权 A、B，当请求模型列表，那么返回 A、B 两项，各带上下文长度和能力标记 | 必须 | `enterprise-server` |
| R17 | 服务端不以明文保存密码，也不把密码写进日志 | PRD §11（密码泄露） | 给定用户 U 已创建并登录过，当检查数据库和服务日志，那么找不到 U 的明文密码 | 必须 | `enterprise-server` |
| R20 | 客户端首次启动显示用户名加密码的登录界面，未登录不能进入工作区 | PRD §5.2 整体流程 1 | 给定全新用户目录，当启动客户端，那么只显示登录界面，侧边栏和会话都不可用 | 必须 | `account` |
| R21 | 登录成功后直接进入工作区 | PRD §5.2 整体流程 2 | 给定正确用户名和密码，当点击登录，那么进入工作区，不再出现任何配置向导 | 必须 | `account` |
| R22 | 登录失败时按原因给出中文提示：密码错误、账号已锁定、账号已停用、无法连接认证服务 | PRD §8 可靠性、§5.2 | 输入错误密码 → 提示"用户名或密码错误"；断开认证服务 → 提示无法连接，客户端不崩溃 | 必须 | `account` |
| R23 | 客户端不把密码写入磁盘或日志，本机只保存刷新令牌，保存文件权限为 `0600` | PRD §5.2、§11 | 给定登录成功，当检查用户目录下所有文件和日志，那么找不到密码；刷新令牌所在文件权限为 `0600` | 必须 | `account` |
| R24 | 再次打开客户端时用刷新令牌自动续期，不要求重新登录 | PRD §5.2 整体流程 4 | 给定已登录并关闭客户端，当重新打开，那么直接进入工作区 | 必须 | `account` |
| R25 | 账号被停用或令牌被吊销时，客户端退回登录界面 | PRD §5.2 整体流程 4、§5.5 验收 4 | 给定用户在使用中，当管理员停用该账号，那么用户下一次请求失败后客户端显示登录界面，并说明原因 | 必须 | `account` |
| R26 | "设置 → 账号"显示用户名、账户名、公司、部门和"退出登录"，不显示充值和余额 | PRD §5.2 客户端改造；对话 | 给定已登录，当打开设置的账号页，那么显示四项资料和退出按钮，没有充值、余额、赠金 | 必须 | `account` |
| R27 | 退出登录时立即清除本机令牌、撤销模型并回到登录界面，服务端吊销失败时在后台重试 | PRD §5.2、§5.5（切换用户）；Q17 | 给定已登录且认证服务不可达，当点击退出登录，那么立即回到登录界面，本机不再有刷新令牌，模型选择器没有模型；认证服务恢复后该刷新令牌被吊销 | 必须 | `account` |
| R28 | 换另一个账号登录后，模型列表只显示新用户的模型 | PRD §5.5（切换用户） | 给定 U1 有模型 A、U2 有模型 B，当 U1 退出后 U2 登录，那么只看到 B | 必须 | `model-access` |
| R29 | 认证地址不是 HTTPS 时客户端拒绝提交密码 | PRD §5.2；Q10 | 给定内嵌认证地址为 `http://` 开头的非本机地址，当点击登录，那么不发出请求并提示连接不安全 | 必须 | `account` |
| R30 | 安装包内嵌认证服务地址、网关地址和内置 key，可选内嵌模型能力清单；不内嵌默认模型 | PRD §5.3 内嵌内容；对话；Q10；Q49 | 给定打包前填好这些值，当在全新机器安装并启动，那么无需任何配置即可登录并拉到模型 | 必须 | `app-boot` |
| ~~R31~~ | 不做：不签发证书，不内嵌内网 CA（Q10） | PRD §5.3、§5.2 | — | — | `app-boot` |
| R32 | `/etc/dsh-kylin/deploy.yml` 存在时，其中的地址覆盖内嵌地址 | PRD §5.3 | 给定 DEB 安装后管理员写入新网关地址，当启动客户端，那么请求发往新地址 | 应该 | `app-boot` |
| R33 | 仓库中提交的文件不含真实的认证地址、网关地址和内置 key，真实值在打包时注入 | PRD §5.3 | 当在仓库中搜索真实地址和 key，那么搜不到；打包产物中能找到 | 必须 | `desktop-app` |
| R34 | 用户界面不显示、不要求填写网关地址和 key，配置文件中不出现 `baseUrl` 和 `apiKey` | PRD §5.3、§5.5 手动配置入口 | 给定已登录，当浏览所有设置页，那么看不到网关地址和 key 的输入项；`cordis.patch.yml` 中没有这两个字段 | 必须 | `model-access` |
| R40 | 登录后不做任何配置，模型选择器中就有本人可用的模型，并能完成一次对话 | PRD §5.5 验收 1 | 全新安装 → 登录 → 在模型选择器中看到本人模型 → 发送消息得到回复 | 必须 | `model-access` |
| R41 | 登录成功和每次启动时重新拉取模型列表 | PRD §5.5 发现时机 | 给定管理员在客户端关闭期间新增模型，当用户启动客户端，那么列表中出现新模型 | 必须 | `intranet-gateway` |
| R42 | 按固定间隔自动重新拉取模型列表，默认 30 分钟，可配置 | PRD §5.5 发现时机 | 给定间隔配置为 1 分钟，当管理员下线模型后等待 1 分钟，那么列表中不再有该模型，客户端未重启 | 必须 | `intranet-gateway` |
| R43 | 用户在模型选择器中点"刷新"立即重新拉取 | PRD §5.5 发现时机 | 给定管理员刚新增模型，当用户点刷新，那么列表立即出现新模型 | 必须 | `model-access` |
| R44 | 拉取模型列表失败后按退避间隔探测网关，探测成功即重新拉取 | PRD §5.5 发现时机；Q15 | 给定断网期间管理员新增了模型，当网络恢复且下一次探测成功，那么列表自动出现新模型，客户端未重启 | 应该 | `intranet-gateway` |
| R45 | 推理请求返回模型不存在或未授权时，立即重新拉取模型列表 | PRD §5.5 发现时机 | 给定用户选中的模型 A 已被收回权限，当发消息被拒绝，那么列表随即更新，A 不再出现 | 必须 | `intranet-gateway` |
| R46 | 模型列表和推理请求都使用当前用户令牌，并附带内置 key | PRD §5.5 凭据改造 | 给定已登录，当抓取客户端发往网关的请求，那么每个请求都带当前用户令牌和内置 key | 必须 | `intranet-gateway` |
| R47 | 未登录时不提供任何内网模型 | PRD §5.5 | 给定未登录，当查看模型目录，那么没有内网模型 | 必须 | `intranet-gateway` |
| R48 | 拉取模型列表失败时，使用该用户上一次成功拉到的列表 | PRD §5.5 兜底模型 | 给定 U 上次拉到 A、B，当网关不可用时启动客户端，那么列表仍显示 A、B | 必须 | `intranet-gateway` |
| R49 | 从未成功拉到模型时提示"无法连接模型服务"，提供重试和进入内网诊断页的入口，不显示写死的兜底模型 | PRD §5.5 兜底模型；Q14 | 给定首次登录时网关不可用，当打开模型选择器，那么显示该提示、重试按钮和诊断入口，列表中没有 `deepseek-r1`、`deepseek-v3` | 必须 | `model-access` |
| R50 | 首次登录不预设模型，由用户在模型选择器中自己选；不写死任何默认模型，后台不提供默认模型设置 | PRD §5.5 默认模型；Q12；Q49 | 给定用户有 A、B 且从未选过模型，当首次登录并打开新会话，那么没有选中任何模型，发消息前提示先选择模型；选了 B 之后新会话默认是 B | 必须 | `model-access` |
| R51 | 按用户记住上次选择的模型 | PRD §5.5 默认模型；Q13 | 给定 U1 选了 B、U2 选了 A，当 U1 退出后 U2 登录并打开新会话，那么默认是 A；U1 再登录时默认是 B | 必须 | `model-access` |
| R52 | 所选模型下线后清空选择，并提示用户重新选择 | PRD §5.5 默认模型；Q49 | 给定用户选中 B，当 B 被下线并刷新，那么不再选中任何模型，提示"B 已不可用，请重新选择模型"，发消息前要先选模型 | 必须 | `model-access` |
| R53 | 模型能力优先采用模型列表返回的上下文长度、图片和推理标记，缺失时用内嵌模型能力清单 | PRD §5.5 模型能力信息 | 给定列表返回 A 的上下文长度 32768，当使用 A，那么按 32768 计算上下文；列表未返回而内嵌清单有值时用内嵌值 | 必须 | `intranet-gateway` |
| R54 | "添加模型""填写 API key"等手动配置入口移除或只读 | PRD §5.5 手动配置入口 | 给定已登录，当打开设置的模型页，那么不能新增 provider、填写 key 或编辑模型列表 | 必须 | `model-access` |
| R60 | 全新用户目录首次启动后，界面不出现 DeepSeek 登录、充值、余额或官方模型 | PRD §5.1 验收、§2.2 | 给定全新用户目录，当启动并登录，那么所有界面中都没有上述内容 | 必须 | `app-boot` |
| R61 | 全新安装后使用登录、对话、工具调用的全过程不访问任何公网地址 | PRD §5.1 验收 | 给定抓包工具，当完成登录、对话、调用一次 Shell 工具，那么抓到的目标地址全部是内网地址 | 必须 | `app-boot` |
| R62 | 会话遥测、产品统计和消息反馈上报默认关闭，用户无法开启 | PRD §5.1 表、§1.2 目标 3 | 给定默认安装，当检查生效的插件组合，那么不含这四类上报插件；设置中没有开启它们的选项 | 必须 | `app-boot` |
| R63 | 公网搜索工具不提供给模型 | PRD §5.1 表 | 给定默认安装，当查看模型可用的工具列表，那么没有公网搜索工具 | 必须 | `app-boot` |
| R64 | 插件源探测和个性化推荐默认关闭 | PRD §5.1 表 | 给定默认安装，当打开插件管理器，那么不向任何插件源发请求，不显示推荐 | 必须 | `app-boot` |
| R65 | 上述移除随安装包生效，用户不需要手动合并任何覆盖配置 | PRD §5.1 改造方式 | 给定全新安装、用户目录中没有补丁文件，当启动，那么 R60 至 R64 全部成立 | 必须 | `app-boot` |
| ~~R70~~ | 不做：沿用旧版本打包方案，不随包带 `bwrap`（Q28） | PRD §6.1 打包工作 1、3 | — | — | `desktop-app` |
| ~~R71~~ | 不做：不随包带 `bwrap`，沙箱沿用现有探测顺序（Q28） | PRD §6.1 打包工作 2 | — | — | `tool-execution` |
| R72 | 沙箱沿用现有方式（系统 `bwrap`，没有时用 Landlock），沙箱内向工作区和 `/tmp` 以外的位置写文件被拒绝；两种都不可用时拒绝执行命令，不在无隔离状态下运行 | PRD §6.1 打包工作 4；Q28 | 给定沙箱生效，当 Shell 工具向主目录写文件，那么写入失败；给定 `bwrap` 和 Landlock 都不可用，当执行 Shell 命令，那么命令不执行并提示沙箱不可用 | 必须 | `tool-execution` |
| R73 | 默认权限预设为可执行 Shell、只能写工作区与 `/tmp`，并逐次询问 | PRD §6.1 配套设置 | 给定默认安装，当模型第一次请求执行 Shell 命令，那么弹出审批；批准后命令只能写工作区与 `/tmp` | 必须 | `tool-execution` |
| R74 | 发布的桌面、Web、headless 组合中没有 `danger-full-access` 权限预设，环境变量、`--permission-mode`、`/permission` 命令、界面预设、工具提权、插件管理工具和子 agent 都拿不到它 | PRD §6.1 配套设置；Q36 | 给定 `DSH_PERMISSION_MODE` 设为 full-access 或用 `--permission-mode danger-full-access` 启动，那么生效的仍是默认预设；Shell 工具申请提权到它时被拒绝；权限选择中没有它 | 必须 | `tool-execution` |
| ~~R75~~ | 不做：包内没有 bubblewrap，无需列出（Q28） | PRD §6.1 打包工作 5、§8 合规 | — | — | `desktop-app` |
| R76 | "设置 → 内网诊断"显示当前使用的沙箱隔离方式 | PRD §6.1 配套设置（P1） | 给定沙箱用 `bwrap` 或 Landlock 运行，当打开内网诊断页，那么"沙箱"一项显示对应的方式 | 应该 | `intranet-gateway` |
| R80 | 安装包内嵌默认系统策略 | PRD §6.2 来源 | 给定没有 `/etc` 下的策略文件，当启动，那么内嵌策略的锁定项生效 | 必须 | `app-boot` |
| R81 | `/etc/dsh-kylin/policy.yml` 存在时，其内容覆盖内嵌策略 | PRD §6.2 来源 | 给定管理员在该文件中锁定另一组权限预设，当启动，那么以该文件为准 | 必须 | `app-boot` |
| R82 | 策略可以锁定允许的权限预设和默认审批策略 | PRD §6.2 首批锁定项 | 给定策略只允许默认预设，当用户在设置中选择其他预设，那么无法选择 | 必须 | `app-boot` |
| R83 | 被策略锁定的字段，用户的 profile、home 补丁和 `--patch` 都改不了 | PRD §6.2 优先级 | 给定策略锁定某插件为禁用，当用户在 `$DSH_HOME/cordis.patch.yml` 和 `--patch` 中启用它，那么启动后它仍是禁用状态 | 必须 | `app-boot` |
| R84 | 策略可以锁定插件的启用和禁用，默认锁定 R60 至 R64 的移除清单 | PRD §6.2 首批锁定项 | 给定默认策略，当用户用补丁启用 `deepseek-account`，那么启动后仍不出现官方登录 | 必须 | `app-boot` |
| R85 | 策略可以锁定模型网关地址和可用模型 | PRD §6.2 首批锁定项 | 给定策略锁定网关地址，当用户用补丁改写网关地址，那么请求仍发往策略中的地址 | 必须 | `app-boot` |
| ~~R86~~ | 移到二期：一期不做插件（Q20） | PRD §6.2 首批锁定项 | — | — | `plugin-market` |
| R87 | 被锁定的设置项在界面上只读，并标注"由管理员配置" | PRD §6.2 | 给定权限预设被锁定，当打开对应设置，那么该项不可编辑并显示该标注 | 必须 | `client-ui` |
| R90 | 用户看得到的品牌名改为"JZ_Harness_Assistant"：窗口标题、菜单与对话框文案、托盘、"关于"、桌面图标名称、Web 标题；图标不改 | PRD §5.4；Q24、Q39 | 给定安装新版本，当查看上述位置，那么显示的都是"JZ_Harness_Assistant"，图标与旧版相同 | 应该 | `desktop-app` |
| ~~R91~~ | 改由 R109 代替：`StartupWMClass`、`dsh://` 协议和数据目录不改名（Q30、Q39） | PRD §5.4 | — | — | `desktop-app` |
| ~~R92~~ | 不做：图标暂不改（Q24） | PRD §5.4 | — | — | `client-ui` |
| R93 | 原生"关于"面板显示上游版权、MIT 许可和许可文件位置 | PRD §5.4、§8 合规；Q29 | 当打开"关于"面板，那么能看到上游版权、MIT 许可和 `THIRD_PARTY_NOTICES.md` 的位置 | 应该 | `desktop-app` |
| R95 | 客户端把登录与身份、模型调用（模型名、token 数）、Shell 命令、文件写入、审批决定、插件安装卸载、策略变更逐条追加写入本地 JSONL 审计日志 | PRD §6.4 | 给定已登录，当依次完成登录、一次对话、一次 Shell 命令、一次文件写入和一次审批，那么审计日志中各有一条记录，带时间和用户名 | 应该 | `sessions` |
| R96 | 审计日志默认不记录对话正文，可通过配置开启 | PRD §6.4 | 给定默认配置，当完成一次对话，那么审计记录中没有提示词和回复正文 | 应该 | `sessions` |
| ~~R97~~ | 暂不做：审计上报目标未定（Q23） | PRD §6.4 形态 | — | — | `sessions` |
| R100 | 一期改动不改变 agent 循环与会话事件格式，升级前保存的会话在新版本中照常打开 | PRD §1.3 非目标 | 给定用旧版本保存的会话，当在新版本中打开，那么会话内容完整显示，可以继续对话 | 必须 | `sessions` |
| R101 | 系统策略在命令行启动和桌面版启动两条路径上都生效 | PRD §6.2；问题 Q37 | 给定策略锁定某插件为禁用，当分别用 `dsh` 命令和桌面应用启动，并在 profile 中启用它，那么两种启动方式下它都是禁用状态 | 必须 | `app-boot` |
| R102 | 管理员可以用 CSV 文件批量导入用户 | PRD §9 问题 2；Q2 | 给定含 3 个用户的 CSV，当导入，那么 3 个用户都创建成功；有一行用户名重复时，该行报错，其余行照常导入 | 必须 | `enterprise-server` |
| R103 | 后台按 OpenAI 兼容协议把推理请求转发到模型的上游地址，支持流式输出 | PRD §5.2 方案 B；Q4 | 给定用户有模型 A，当客户端以流式方式请求 A，那么逐段收到回复，上游收到的请求带的是 A 的上游 key | 必须 | `enterprise-server` |
| R104 | 后台可以同时保存多把有效的内置 key，更换内置 key 时新旧并存 | PRD §5.3、§9 问题 3；Q5 | 给定后台有 K1、K2 两把有效内置 key，当分别带 K1、K2 请求模型列表，那么都受理；停用 K1 后带 K1 的请求被拒绝 | 必须 | `enterprise-server` |
| R105 | 访问令牌默认 15 分钟过期，刷新令牌默认 30 天未使用即过期，管理员可改 | PRD §5.2；Q6 | 给定默认设置，当访问令牌签发 16 分钟后仍被使用，那么被拒绝；刷新令牌 31 天未使用后刷新被拒绝 | 必须 | `enterprise-server` |
| R106 | 打包时内嵌值可以来自本地未提交的配置文件或 CI 变量，两者都有时以 CI 变量为准 | 对话；PRD §5.3；Q11 | 给定本地文件写网关地址 G1、CI 变量写 G2，当打包，那么包内是 G2；只有本地文件时包内是 G1 | 必须 | `desktop-app` |
| R107 | 内嵌策略在 DEB 和 AppImage 上都强制生效 | PRD §6.2、§9 问题 8；Q18 | 给定 AppImage 安装、没有 `/etc` 下的策略文件，当用户在补丁中改写锁定字段，那么启动后锁定值不变 | 必须 | `app-boot` |
| R108 | 锁定字段上的 `!!js` 表达式、补丁插入的新行和环境变量都改不了锁定值 | PRD §6.2；Q19 | 给定权限预设被锁定，当用户分别用 `!!js` 表达式、插入新行、设置 `DSH_PERMISSION_MODE` 去改它，那么启动后仍是锁定值 | 必须 | `app-boot` |
| R109 | `.desktop` 文件的显示名改为新品牌，`StartupWMClass`、`dsh://` 协议和数据目录保持不变 | PRD §5.4；Q30、Q39 | 当检查安装后的 `.desktop` 文件，那么 `Name` 是新品牌，`StartupWMClass` 与协议不变；升级后原有会话和设置仍在 | 应该 | `desktop-app` |
| R110 | 打包时内嵌配置缺失或无效则打包失败；运行时仍缺失或无效时显示错误页，请用户联系管理员 | PRD §5.3；Q33 | 给定未填网关地址，当打包，那么打包失败并指出缺的项；给定安装后内嵌配置被损坏，当启动，那么显示错误页而不是空的模型列表 | 必须 | `app-boot` |
| R111 | 发布的组合中不含 R60 至 R63 移除的插件，构建时有检查拦截 | PRD §5.1；Q34 | 给定有人把 `deepseek-account` 重新加回发布的组合，当运行检查，那么检查失败并指出该插件 | 必须 | `app-boot` |
| R112 | 因退出登录而中断的对话显示"已退出登录"，不提 DeepSeek | PRD §5.2；Q35 | 给定一轮对话正在运行，当用户退出登录，那么该轮显示"已退出登录" | 必须 | `account` |
| ~~R113~~ | 改由 R29、R114 代替：内网走 HTTPS（Q10 更正） | PRD §5.2；Q10 | — | — | `account` |
| R114 | 客户端信任操作系统证书库中的证书，不内嵌 CA 也能以 HTTPS 访问认证服务和网关 | PRD §5.2、§5.3；Q10 | 给定服务端证书由已装进操作系统证书库的内网 CA 签发、安装包未内嵌 CA，当用户登录并拉取模型，那么证书校验通过、登录成功并拉到模型 | 必须 | `account` |
| R115 | 客户端打包内嵌的认证地址与网关地址改为自建域名：`authBase=https://harness.jz/auth`、`gatewayBase=https://harness.jz/v1`，走标准 HTTPS 443 端口，地址中不出现显式端口和 IP 字面量 | 变更请求 2026-12-11 | 给定本次打包产出的 `enterprise.json`，当检查其中 `authBase` 与 `gatewayBase`，那么分别是 `https://harness.jz/auth` 与 `https://harness.jz/v1`，且整个文件中搜不到任何 IP 字面量 | 必须 | `desktop-app` |
| R116 | 内网 DNS 提供自建域名 `harness.jz` 的 A 记录，解析到网关服务器 `10.128.4.9` | 变更请求 2026-12-11 | 给定终端使用内网 DNS（AD DNS / dnsmasq / CoreDNS，试点期允许 hosts 文件），当解析 `harness.jz`，那么返回 `10.128.4.9` | 必须 | `enterprise-server` |
| R117 | 服务端 TLS 证书由既有内网根 CA 签发，`CN=harness.jz`，SAN 至少含 `DNS:harness.jz`，过渡期可同时含 `IP:10.128.4.9` | 变更请求 2026-12-11 | 给定已信任该根 CA 的现有客户端，当访问 `https://harness.jz`，那么证书校验通过，无需重新分发任何信任材料 | 必须 | `enterprise-server` |
| R118 | 域名接入支持 443 直绑与反向代理两种部署形态，反向代理转发流式推理（SSE）响应时不得缓冲 | 变更请求 2026-12-11 | 给定客户端经反向代理以流式方式调用 `https://harness.jz/v1/chat/completions`，当上游逐段产出，那么客户端逐段收到（`proxy_buffering off`、`X-Accel-Buffering: no`），无整段积压 | 应该 | `enterprise-server` |
| R119 | 旧 IP+端口打包的客户端可通过系统策略迁移到域名网关：在 `policy.yml` 中写 `lockedGatewayBase=https://harness.jz/v1` | 变更请求 2026-12-11 | 给定内嵌 `https://10.128.4.9:18088/v1` 的旧包安装了该策略，当启动并登录，那么模型列表与推理请求都发往 `https://harness.jz/v1`，无需重新打包 | 必须 | `app-boot` |
| R120 | `harness.jz` 名称解析失败时，客户端按既有退避探测与缓存回退处理，并能在诊断入口看到失败原因 | 变更请求 2026-12-11 | 给定 DNS 故障期间启动客户端，当模型列表拉取失败，那么沿用上一次成功拉到的列表（如有）并按退避间隔重试；从未拉到过时不显示写死的模型 | 应该 | `intranet-gateway` |
| R121 | 部署包内置 `nginx:stable-alpine` 离线镜像：固定 `linux/amd64` 平台并锁定镜像摘要（digest）导出为镜像 `.tar`，不依赖任何在线镜像仓库 | 变更请求 2026-12-12 | 给定离线部署包与无外网目标机，当执行 `docker load` 载入该 `.tar`，那么得到摘要与清单一致的 nginx 镜像，可直接用于启动 443 反向代理容器 | 必须 | `enterprise-server` |
| R122 | `enterprise-server` 提供容器化离线运行镜像：基于 `node:24-slim`，内置预构建的服务端程序与 Ant Design 管理后台 `static/` 资源，容器内不做任何在线 `npm install`；入口脚本解析本容器非通配 IPv4 注入 `DSH_ENTERPRISE_HOST`，满足 `WebServer.Config` 拒绝通配监听地址的约束 | 变更请求 2026-12-12 | 给定该离线镜像在无外网目标机上启动，当容器就绪，那么认证、网关与管理后台接口全部可用，容器日志与抓包中没有任何外网下载记录 | 必须 | `enterprise-server` |
| R123 | 部署包提供 `docker-compose.yml`：nginx 容器监听 443 终结 TLS 并按无缓冲方式转发流式推理（`proxy_buffering off`、`gzip off`、`X-Accel-Buffering: no`、读写超时不低于 600 秒），`enterprise-server` 的 SQLite 数据挂持久卷；配套一键离线部署脚本 `load-and-deploy.sh` 与全包校验文件 `SHA256SUMS.txt` | 变更请求 2026-12-12 | 给定校验通过的部署包，当在无外网目标机上运行 `load-and-deploy.sh`，那么两个容器全部启动且 `https://harness.jz/healthz` 返回 200；流式请求逐段到达客户端；重启宿主机后容器与数据库数据自动恢复 | 必须 | `enterprise-server` |
| R124 | 提供纯中文离线部署指南：复用既有 `harness.jz` 证书、环境变量与 DNS 资产，不重新签发证书；离线包导出完成后，构建机上不残留任何运行中的服务端相关容器 | 变更请求 2026-12-12 | 给定按指南在构建机执行导出流程，当导出完成，那么部署包内镜像与配置文件齐全且校验和一致，构建机上 `docker ps` 查不到任何服务端相关容器；目标机按指南部署的全过程不访问任何公网地址 | 必须 | `enterprise-server` |
| R126 | 用户可见的客户端包文件名与二进制由 `deepseek-harness` 更名为 `jz-harness`：AppImage 产物 `jz-harness-<版本>-<架构>.AppImage`、便携压缩包 `jz-harness-<版本>-<架构>.AppImage.tar.gz`、DEB 产物 `jz-harness_<版本>_<架构>.deb`（DEB 包名 `jz-harness`、安装目录 `/opt/jz-harness`）、包内启动器 `jz-harness` 与主可执行文件 `jz-harness.bin`；Linux `productName` 与 `executableName` 同步改为 `jz-harness`，`StartupWMClass` 随桌面入口一并更新为 DEB `jz-harness` / AppImage `jz-harness-appimage`，保证任务栏窗口与启动器配对 | 变更请求 2026-12-12 | 给定本次打包产出，当逐个检查产物文件名、`dpkg -I jz-harness_*.deb` 的 `Package` 字段、安装后的 `/opt` 目录与桌面入口的 `StartupWMClass`，那么全部是 `jz-harness` 系命名（DEB `jz-harness`、AppImage `jz-harness-appimage`），系统内找不到任何 `deepseek-harness` 命名的新产物 | 必须 | `desktop-app` |
| R127 | 桌面入口（`.desktop`）、启动器、窗口标题与"关于"面板统一显示 `JZ Harness`（中文显示名 `机载Harness办公助手`）；内部技术标识一律不改：`deepseek-harness-enterprise` 仓库名、`@deepseek-ai/*` npm 作用域（含 Electron `app.name` 与 `userData` 依赖的包名 `@deepseek-ai/dsh-desktop`）、`DSH_*` 环境变量与 secrets、`dsh` CLI、`dsh-enterprise-server:0.1.1-offline` 服务端镜像标签、`enterprise.json` 与 `systemPolicy` 字段、`dsh://` 协议、`appId: com.deepseek.harness.desktop` | 变更请求 2026-12-12 | 给定安装新包并启动，当查看开始菜单项、窗口标题与"关于"面板，那么显示的都是 `JZ Harness`（中文环境为 `机载Harness办公助手`）且无旧品牌字样；当检查上述内部标识对应的仓库、npm 包、环境变量、命令与协议，那么全部照旧可用，Electron `userData` 目录位置不变 | 必须 | `desktop-app` |
| R128 | 提供旧包 `deepseek-harness`（revision 6）升级到新包 `jz-harness`（revision 7+）的迁移指引：DEB 包名与安装路径改变使 `apt`/`dpkg` 视为不同包，指引要求安装新包前后卸载旧 DEB（`sudo apt remove deepseek-harness`）以避免重复桌面菜单项，并说明 `/opt/DeepSeek Harness` 与 `/opt/jz-harness` 的共存与清理；AppImage 用户直接替换 `.AppImage` 文件并重新执行"添加到应用菜单"（自动清理带所有权标记的旧 `deepseek-harness-appimage.desktop` 入口）；说明用户数据兼容（核心 `dsh` profile/会话/凭证与 Electron `userData` 均不变；语音模型缓存与便携数据回退目录随更名迁移） | 变更请求 2026-12-12 | 给定装有 revision 6 DEB 的终端按指引升级到 `jz-harness_*.deb` 并卸载旧包，那么开始菜单只有一个客户端入口，原有登录状态与会话完整保留且可直接继续对话 | 必须 | `desktop-app` |
| R129 | 提供手动触发的 GitHub Release 重发布工作流（`.github/workflows/publish-release-artifacts.yml`）：校验输入（`run_id`、`tag`、目标 commit、标题），逐架构核对源 Run 产物的 `kylin-build.json` `sourceCommit` 与目标 commit 一致且非脏检出，并按 `SHA256SUMS` 逐文件复核后，才把 6 个 `jz-harness*` 包（x64/arm64 各 AppImage、便携压缩包与 DEB）发布为 Release | 变更请求 2026-12-12 | 给定源打包 Run 的 artifacts 未过期，当手动触发该工作流并填写 `run_id`、`tag` 与目标 commit，那么任何输入不合法、`sourceCommit` 与目标不符、校验和缺失或不匹配的发布都被拒绝；全部通过时 Release 恰好包含 6 个 `jz-harness*` 包与 SHA-256 清单 | 必须 | `desktop-app` |

- 一行只写一个能观察到的行为。出现"并且还要"，就拆成两行。
- 验收标准写成能检查的例子（给定……当……那么……，或者输入→输出），不是把需求再说一遍。
- 不写类名、库和实现步骤，这些属于技术方案。"要快""要稳"这类词，改写成能测量的标准；PRD 给不出数字的，记进最后一节。
- 优先级只用"必须"和"应该"。将来再做、二期、锦上添花的，放进"这次不做"，除非需求方明说这次要做。
- 来源格写 PRD 的章节。有几份文档时写"文档 + 章节"，例如 `BRD §2.3`。
- 编号一旦给出，就不重排、不回收。不要的那一行，把编号划掉（`~~R3~~`），在需求格写上原因。

## 交付批次

需求方 2026-11-19 定下（Q43）。测试计划覆盖两批，实现按批推进；第二批不降低优先级，只排在后面。

| 批次 | 内容 | 需求 |
|---|---|---|
| 第一批（核心闭环） | 后台服务、客户端登录、内嵌配置、模型自动发现 | R1–R17、R102–R105；R20–R29、R112、R114；R30、R32–R34、R106、R110；R40–R54；R100 |
| 第二批 | 移除公网插件、权限锁定、系统策略、品牌、审计 | R60–R65、R111；R72–R74、R76；R80–R85、R87、R101、R107、R108；R90、R93、R109；R95、R96 |

## 这次不做

| 事项 | 来源 | 不做的原因 |
|---|---|---|
| 后台的插件管理、技能管理，客户端内置服务端插件源与插件安装卸载 | 对话；PRD §7 NEW-04、PLG-02 | 需求方明确一期先不做插件和技能，插件源稍后另行提供 |
| 签发证书与内嵌内网 CA | Q10 | 需求方说明内网已走 HTTPS，不需要开发方创建证书；客户端改用操作系统证书库（R114） |
| 随包附带 `bwrap`、bubblewrap 许可声明 | Q28 | 沿用旧版本打包方案 |
| 更换图标 | Q24 | 需求方要求图标暂不改 |
| 审计上报到内网审计系统 | Q23 | 需求方要求暂不处理 |
| 网络出口白名单（含策略中的白名单锁定项） | PRD §6.3、§6.2 首批锁定项 | 不在一期选定的章节中 |
| 真机验收清单（FUSE、KYSEC、断网全流程） | PRD §4.3、§6.1 打包工作 6 | 不在一期选定的章节中，需要人工在真机上执行 |
| 打包与构建流水线维护、产物公网地址扫描 | PRD §4.1、§4.2 | 不在一期选定的章节中 |
| rc.2 合入 `main` 与上游同步 | PRD §4.4 | 不在一期选定的章节中 |
| 包名 `@deepseek-ai/*` 改名 | PRD §5.4 | PRD 明确本期不改，只改用户可见层 |
| 多网关、Anthropic 兼容协议 | PRD §3 MDL-03、§7 NEW-01 | P2，以后再考虑 |
| 知识库预配置、提示词增强默认开启、用量配额、内网更新通道、离线语音、离线 Web、界面水印、WPS/OFD | PRD §7 NEW-02、NEW-03、NEW-05 至 NEW-10 | 不在一期选定的章节中 |
| 策略设定是否允许安装本地插件（原 R86） | PRD §6.2 首批锁定项 | 一期不做插件，移到二期（Q20） |
| SSH 远端使用内置 `bwrap` | 问题 Q38 | SSH 远端不在一期范围，远端用自己的 bwrap |
| 安装路径、协议名、数据目录、内部标识和命令行帮助改名 | PRD §5.4；问题 Q39 | 只改用户看得到的品牌，避免数据迁移 |
| SDK、`sdk-minimal`、ACP 默认模型与权限预设改造 | 问题 Q34、Q36 | 不对外发布，官方插件包留在仓库 |
| 对接 LDAP 等现有目录 | PRD §9 问题 2；问题 Q2 | 一期用管理员创建和 CSV 导入 |
| LoongArch64 支持 | PRD §3 PLT-04 | P2，需求待确认 |
| 独立安全审计、管理员手册与故障排查手册 | PRD §3 SEC-07、DOC-01、§8 文档 | 上线前另行安排，不属于本次代码改动 |
| 数据与日志脱敏的既有能力维护 | PRD §6.5 | 现有能力不变；新功能遵守同一原则，已体现在 R13、R17、R23 |
| 冷启动和空闲内存指标 | PRD §8 性能 | 属于整机验收指标，不在一期选定的章节中 |
| 模型推理服务和知识库服务本身 | PRD §1.3 | PRD 列为非目标 |
| Windows、macOS 版本 | PRD §1.3 | PRD 列为非目标 |
| 修订说明、现状核查、需求总览、实施计划、风险、附录 A | PRD §0、§2、§3、§10、§11、附录 A | 背景与汇总内容，其中一期相关的行为已由上面各行覆盖 |

## 动到的功能模块

| 功能模块 | 服务或子模块 | 相关需求 | 现在的代码 |
|---|---|---|---|
| `enterprise-server` | 新建服务端应用 | R1–R17 | 无现成实现。可参考 `packages/host/webserver/src/index.ts:357`（原生 `node:http`）、`packages/storage/storage-sqlite/src/index.ts:57`（只有 KV）；启动规则见 `docs/architecture.md:43`、`scripts/verify-application-entrypoints.ts:26` |
| `account` | 登录界面与工作区挡板 | R20、R21、R22 | `packages/client/ui-settings-account/src/client/onboarding-state.ts:221`（引导只在已登录时显示）、`packages/client/ui-settings-account/src/client/OnboardingSurface.tsx:21`（`acquireOverlayInert`）、`packages/client/ui-settings-account/src/client/SignInDialog.tsx:33-38` |
| `account` | 授权流程与 Remote 登录方法 | R21、R24 | `packages/credentials/authorization/src/index.ts:209`（`registerFlow`）、`packages/credentials/authorization/src/types.ts:39-55`（`secret` prompt）、`packages/credentials/deepseek-account/src/index.ts:75`、`packages/api/account-controller/src/index.ts:66` |
| `account` | 刷新令牌存储 | R23、R24 | `packages/credentials/credentials/src/types.ts:54`（`GrantRecord`）、`packages/credentials/credentials-local/src/index.ts:703`（`mode: 0o600`）、`packages/credentials/deepseek-account-platform/src/index.ts:19`（payload 只有 `token`） |
| `account` | 失效与退出 | R25、R27 | `packages/credentials/deepseek-account-platform/src/index.ts:321-343`、`packages/credentials/deepseek-account-platform/src/index.ts:462-481`、`packages/client/ui-settings-account/src/client/AccountMenu.tsx:41`（只弹 Toast） |
| `account` | 设置账号页 | R26 | `packages/client/ui-settings-account/src/client/AccountSection.tsx:181`（只显示 name）、`packages/client/ui-settings-account/src/client/AccountSection.tsx:197-230`（余额、赠金、充值） |
| `account` | HTTPS 校验 | R29、~~R113~~、R114 | `packages/credentials/deepseek-account-platform/src/protocol.ts:22-27`（启动时校验，不是点击登录时） |
| `intranet-gateway` | `dsh-llm-intranet-sync` 发现与凭据 | R41、R42、R44–R48、R53 | `packages/llm/dsh-llm-intranet-sync/src/config.ts:34-36`、`packages/llm/dsh-llm-intranet-sync/src/index.ts:52,66-100`、`packages/llm/llm-pi-ai/src/context-adapter.ts:24`（推理 header waterfall）、`packages/llm/llm-pi-ai/src/discovery.ts:313-326`（发现无 hook）、`packages/llm/llm-pi-ai/src/stream.ts:42-50`；定时刷新参考 `packages/llm/llm-deepseek/src/listing-cache.ts:165-176` |
| `intranet-gateway` | 内网诊断页 | R76 | `packages/client/ui-settings-intranet/src/index.ts:81-100`、`packages/client/ui-settings-intranet/src/client/IntranetSection.tsx:71-85`、`packages/sandbox/sandbox-local/src/index.ts:142`（runner 名为私有字段） |
| `model-access` | 模型选择器 | R28、R43、R49、R52 | `packages/client/ui-model-selection/src/client/ModelSelect.tsx:611`、`packages/client/ui-model-selection/src/client/catalog.ts:96-98`、`packages/client/ui-model-selection/src/client/provider-order.ts:8-11` |
| `model-access` | 默认模型与记忆 | R40、R50、R51、R52 | `packages/api/session-controller/src/index.ts:323-334`（写死 `deepseek-account`）、`packages/bundle/base/cordis.patch.yml:90-94`（写死 `deepseek-official`/`deepseek-flash`）、`packages/api/session-controller/src/commands.ts:169-175,355`、`packages/core/agent-default-model/src/index.ts:82-95` |
| `model-access` | 模型设置页 | R34、R54 | `packages/client/ui-settings-models/src/client/ModelsSection.tsx:580-592`、`packages/client/ui-settings-models/src/client/ProviderEditor.tsx:425,528`、`packages/bundle/web-app/cordis.patch.yml:311-312` |
| `app-boot` | 内嵌配置 | R30、R32 | `packages/boot/app-boot/src/index.ts:137`（`NODE_EXTRA_CA_CERTS` 只能来自进程环境）、`apps/desktop/src/host-process.ts:212,222`、`packages/web/web-fetch-http/src/network.ts:43` |
| `app-boot` | 官方插件移除 | R60–R65 | `packages/bundle/base/cordis.patch.yml:120-123,218-221,470-481,531-535`、`packages/bundle/web-app/cordis.patch.yml:37-64,143-144`、`packages/client/ui-plugin-manager/src/index.ts:27`、`apps/cli/config/examples/intranet/client.overlay.yml:1-18` |
| `app-boot` | 系统策略层 | R80–R85 | `packages/boot/app-boot/src/profile-context.ts:114-129`、`vendor/include/src/patch.ts:101-104`、`packages/boot/app-boot/src/index.ts:516,571-589`、`apps/cli/src/profile-boot.ts:316-326` |
| `tool-execution` | 权限预设 | R73、R74、R82 | `packages/bundle/base/cordis.patch.yml:243-276`、`packages/interaction/permission-presets/src/index.ts:176-192` |
| `plugin-market` | 本地插件安装（代码在 `plugin-manager`） | R86 | `packages/boot/plugin-manager/src/install-spec.ts:69-75`、`packages/boot/plugin-manager/src/index.ts:54,873` |
| `sessions` | 审计日志插件 | R95–R97 | `packages/core/session/src/index.ts:76`、`packages/core/tools/src/events.ts:49`、`packages/fs/fs/src/index.ts:66`、`packages/interaction/user-approval/src/types.ts:55`、`packages/boot/plugin-manager/src/types.ts:424`、`packages/session/session-telemetry/src/index.ts:44,108`、`packages/util/home-paths/src/index.ts:160` |
| `sessions` | 会话格式 | R100 | `packages/core/session/src/types.ts:90`（`SESSION_FORMAT_VERSION = 4`）、`packages/core/session/src/types.ts:287`、`packages/session/session-persistence-jsonl/src/format.ts:340` |
| `desktop-app` | Linux 打包与内嵌配置注入 | R30、R31、R33 | `apps/desktop/linux-electron-builder.config.mjs:75-83,97-100`（构建时只注入 commit；`extraResources` 只有 `runtime/` 与图标）、`apps/desktop/scripts/package-kylin.ts:96-102`、`scripts/kylin-ci.mjs:118-127`、`.github/workflows/kylin-package.yml:79-87`；可参照 `apps/desktop/scripts/desktop-policy-environment.mjs:18-25` |
| `desktop-app` | 内置 bwrap、启动脚本与冒烟测试 | R70、R72、R75 | `apps/desktop/linux-electron-builder.config.mjs:102-111`（`normalizeLinuxPackagePermissions`）、`apps/desktop/scripts/linux-launcher.sh:1-61`（不改 `PATH`）、`.github/workflows/kylin-package.yml:99-121`、`scripts/gen-third-party-notices.ts:743` |
| `desktop-app` | 品牌、桌面入口与协议 | R90、R91、R93 | `apps/desktop/electron-builder.yml:2-17`、`apps/desktop/linux-electron-builder.config.mjs:67,84`、`apps/desktop/src/appimage-shortcut.ts:87-90`、`apps/desktop/src/linux-distribution.ts:39`、`apps/desktop/src/main.ts:1120-1127,1473` |
| `tool-execution` | 沙箱 runner 查找 | R71 | `packages/sandbox/sandbox-local/src/index.ts:69-75`（只按 `PATH` 找 `bwrap`）、`packages/sandbox/sandbox-local/src/index.ts:349`（argv 写死）、`packages/sandbox/sandbox-local/src/index.ts:55`（`runnerCommand` 会跳过探测） |
| `client-ui` | 品牌标识 | R92 | `packages/client/ui-brand-official/src/client/index.ts:16-22`、`packages/client/ui-primitives/src/FishLogo.tsx:15`、`packages/client/ui-primitives/src/BrandWordmark.tsx:16` |
| `client-ui` | 管理员锁定提示 | R87 | `packages/client/ui-settings-models/src/client/ModelsSection.tsx:417,447`（只有整文档只读）、`packages/client/ui-permission-presets/src/client/PermissionSelect.tsx:77,180` |

## 留给澄清的疑点

记录时发现的矛盾、含糊、缺材料、没给上限的地方，一条一行，写上来源和相关需求。`clarify` 会把它们搬进问题表，然后清空这一节。

## 变更请求（2026-12-11 追加）——企业网关访问方式由固定 IP+端口改为自建域名

> 本节为追加记录，只新增 R115–R120；历史编号一律不重排、不回收、不改写。变更详见 `README.md` 的"需求变更记录"。

- 背景：一期交付的固定 IP+端口访问方式（`https://10.128.4.9:18088/v1`）在 IP 调整、端口记忆与证书续期上运维成本高，需求方要求改为自建域名 `harness.jz`，DNS 解析指向 `10.128.4.9`，客户端打包内嵌域名地址、零 IP 字面量。
- 客户端访问地址：认证 `https://harness.jz/auth`，网关 `https://harness.jz/v1`；标准 HTTPS 443，地址不含显式端口；打包产物 `enterprise.json` 中不出现任何 IP 字面量（R115）。
- 内网 DNS：为 `harness.jz` 添加指向 `10.128.4.9` 的 A 记录，部署于 AD DNS / dnsmasq / CoreDNS 均可；试点期允许终端用 hosts 文件过渡（R116）。
- TLS 证书：SAN 至少含 `DNS:harness.jz`，过渡期可加 `IP:10.128.4.9` 以兼容直连 IP 的旧方式；由既有内网根 CA 签发，现有已信任该 CA 的客户端平滑兼容（R117）。443 可由 `enterprise-server` 直接绑定，或经 nginx / caddy 反向代理终结 TLS；反向代理必须对 SSE 流式响应关闭缓冲（`proxy_buffering off`、`X-Accel-Buffering: no`）（R118）。
- 存量客户端迁移：旧 IP 打包的客户端不重新打包，通过系统策略 `policy.yml` 写 `lockedGatewayBase=https://harness.jz/v1` 迁移到域名网关（R119）；DEB 场景亦可用 `/etc/dsh-kylin/deploy.yml` 覆盖地址（R32 既有机制）。
- DNS 失败诊断：`harness.jz` 名称解析失败（"名称解析失败"类错误）时复用既有退避探测与上一次成功列表的缓存回退，诊断入口可见失败原因，不显示写死的兜底模型（R120，与 R44、R48、R49 同一机制）。

## 变更请求（2026-12-12 追加）——纯内网离线 Docker 镜像包部署

> 本节为追加记录，只新增 R121–R124；历史编号一律不重排、不回收、不改写。变更详见 `README.md` 的"需求变更记录"。

- 背景：部署机完全无外网（或出口受控），在线 `docker pull`、`npm install` 均不可行，需要一份零外网依赖的离线 Docker 部署包，把 nginx 反向代理与 `enterprise-server` 整体容器化离线交付。
- nginx 镜像：`nginx:stable-alpine` 固定 `linux/amd64` 平台并锁定镜像摘要（digest），`docker save` 导出为镜像 `.tar`，随包附镜像清单与全包校验文件（R121）。
- 服务端镜像：`node:24-slim` 基底，内置预构建的 `enterprise-server` 与 Ant Design 管理后台 `static/` 资源，容器内零在线 `npm install`；入口脚本把本容器非通配 IPv4 解析为 `DSH_ENTERPRISE_HOST`，满足 `WebServer.Config` 拒绝 `0.0.0.0`/`::` 通配地址的约束（R122）。
- 编排与一键部署：`docker-compose.yml` 由 nginx 监听 443 终结 TLS，流式（SSE）转发不缓冲（`proxy_buffering off`、`gzip off`、`X-Accel-Buffering: no`、读写超时不低于 600 秒），SQLite 数据挂持久卷；`load-and-deploy.sh` 在目标机上完成校验、镜像载入与容器启动（R123）。
- 部署指南：纯中文离线部署指南复用既有 `harness.jz` 证书、环境变量与 DNS 资产，不重新签发证书；导出完成后构建机上不残留任何运行中的服务端容器（R124）。
- 明确不做：可选的 caddy 备份反向代理（原拟 R125）：需求方决定仅用 nginx 即可覆盖 443 TLS 与 SSE 无缓冲的全部要求，离线包不含 `caddy:2-alpine` 镜像、`Caddyfile` 与 `docker-compose.caddy.yml`。

## 变更请求（2026-12-12 追加）——产品文件与标识更名（deepseek-harness → jz-harness）

> 本节为追加记录，只新增 R126–R128；历史编号一律不重排、不回收、不改写（R125 为已取消的 caddy 备份反向代理，编号不复用）。变更详见 `README.md` 的"需求变更记录"。

- 背景：客户端包的文件名、DEB 包名、安装目录与启动器仍沿用上游 `deepseek-harness` 命名，用户在软件中心、开始菜单与文件管理器中看到的都是 DeepSeek 品牌字样；需求方要求把用户可见的产品文件与标识统一更名为 `jz-harness` / `JZ Harness`，同时不动任何内部技术标识。
- 包文件名与安装路径（R126）：AppImage 产物、便携压缩包（`*.AppImage.tar.gz`）、DEB 产物与 DEB 包名统一改为 `jz-harness` 系命名，安装目录改为 `/opt/jz-harness`，包内启动器为 `jz-harness`、主可执行文件为 `jz-harness.bin`；Linux `productName`/`executableName` 同步改为 `jz-harness`，`StartupWMClass` 随桌面入口一并更新为 DEB `jz-harness` / AppImage `jz-harness-appimage`，保证任务栏窗口与启动器配对。
- 展示名与内部标识（R127）：`.desktop` 桌面入口、启动器、窗口标题与"关于"面板统一显示 `JZ Harness`（中文显示名 `机载Harness办公助手`）；`deepseek-harness-enterprise` 仓库、`@deepseek-ai/*` npm 作用域（含包名 `@deepseek-ai/dsh-desktop`，Electron `app.name`/`userData` 随之不变）、`DSH_*` 环境变量与 secrets、`dsh` CLI、`dsh-enterprise-server:0.1.1-offline` 服务端镜像标签、`enterprise.json`/`systemPolicy` 字段、`dsh://` 协议与 `appId` 全部保留不改。
- 升级与迁移（R128）：旧包（revision 6）与新包（revision 7+）之间给出明确升级指引，覆盖 DEB 先/后卸载避免重复菜单项、`/opt/DeepSeek Harness` 与 `/opt/jz-harness` 双目录共存与清理、AppImage 文件替换与"添加到应用菜单"重跑（自动清理带 `X-DeepSeek-Harness-AppImage=true` 标记的旧 `deepseek-harness-appimage.desktop`）、用户数据兼容（核心 `dsh` profile/会话/凭证位于 `~/.dsh`，Electron `userData` 取自包名 `@deepseek-ai/dsh-desktop`、位置不变；语音模型缓存 `~/.local/share/deepseek-harness/voice/<deb|appimage>` 迁移到 `~/.local/share/jz-harness/voice/<deb|appimage>`，便携数据回退目录 `.deepseek-harness-data` 更名为 `.jz-harness-data`）；详见 `docs/kylin/enterprise-gateway-harness-jz.md` 的升级说明章节。

## 变更请求（2026-12-12 追加）——手动 GitHub Release 重发布工作流

> 本节为追加记录，只新增 R129；历史编号一律不重排、不回收、不改写。变更详见 `README.md` 的"需求变更记录"。

- 背景：打包流水线的产物先经完整验证再保留为 Run artifacts，发布为 GitHub Release 此前需要人工下载、核对与上传；需求方要求补一个纯手动的重发布工作流，把已验证产物直接从源 Run 转发布为 Release，零本地中转。
- 工作流（R129）：`.github/workflows/publish-release-artifacts.yml` 仅手动触发（`workflow_dispatch` 输入 `run_id`、`tag`、目标 commit 与标题）：先做输入校验（拒绝非数字 `run_id`、非 40 位小写十六进制目标 commit、以 `-` 开头或含非法字符的 `tag`/标题），再逐架构核对源 Run 的 `kylin-build.json`——`sourceCommit` 必须等于目标 commit、`sourceDirty` 必须为 false、双架构 GUI 验证标记（`appimage-diagnostics-and-local-plugin-gui`、`deb-diagnostics-and-local-plugin-gui`）齐全，并按 `SHA256SUMS` 逐文件复核校验和；全部通过后才把恰好 6 个 `jz-harness*` 包（x64/arm64 各 AppImage、便携压缩包与 DEB）发布为 Release 并附 SHA-256 清单。
- 明确不做：不重新构建任何产物、不发布未经源 Run 验证的文件；工作流只做转发布与复核，产物本身仍由 `kylin-package.yml` 打包流水线产出。
