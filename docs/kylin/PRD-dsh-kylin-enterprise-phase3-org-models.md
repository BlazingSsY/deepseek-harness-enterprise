# 机载Harness企业内网定制版（三期）—— 组织单位分级管理、Excel 批量建户与按公司模型权限管控 PRD

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v3.4（三期需求基线：组织单位分级、“公司-部门”五要素档案、离线 Excel `.xlsx` 批量导入、按公司模型权限管控、客户端登录页强制选单位（管理员免选）与副标题精简、主页面顶部无底色红字涉密提醒及左上角品牌名全缩放比例完整显示） |
| 编写日期 | 2026-12-13 |
| 目标仓库 | 企业版独立子仓库 `BlazingSsY/deepseek-harness-enterprise`（本地路径 `D:/Git Project/Deepseek Harness Kylin/enterprise`，Git Submodule） |
| 当前代码基线 | 企业版 `main` 分支最新发布标签 `v0.1.1-dsh.7`（已完成一期统一登录策略加固、二期 Ant Design v5 管理后台重构、`harness.jz` 域名化网关接入及 `jz-harness` 产品标识统一） |
| 视觉风格参考 | 客户端登录页与受控标识参考 `D:/Git Project/Deepseek Harness Kylin/login-ui/login-ui/`；服务端管理后台延续二期 Ant Design v5 现代商务专业风格（参考 `D:/Git Project/前端设计/B-S架构典型UI参考.html#s=crm&st=modern&p=harbour&v=queue`，Harbour 海港蓝 `#1d5fd1` + `#f4f6f9` 底色 + 单层细边框面板 + 右侧抽屉范式） |
| 前置文档 | 一期 PRD `docs/kylin/PRD-dsh-kylin-enterprise.md`；二期 PRD `docs/kylin/PRD-dsh-kylin-enterprise-phase2.md`；网关域名化规范 `docs/kylin/enterprise-gateway-harness-jz.md` |
| 状态 | 待实施（交由 `项目Leader` 统筹技术设计、开发、双模型评审与门禁验证） |

---

## 1. 背景与本期目标

### 1.1 业务背景与现状差距

结合企业版当前最新代码基线（发布标签 `v0.1.1-dsh.7`，SQLite `ENTERPRISE_SERVER_SCHEMA_VERSION = 2`），面向集团公司及下辖多级成员单位的实际人员管理与大模型灰度投放需求，现有实现存在四项核心差距：

1. **缺乏组织单位分级管理能力**：当前 `users` 表仅以自由文本列 `company` 与 `department` 存储组织信息，没有独立的单位组织树模型，无法表达“本公司及下辖众多成员单位（如现实组织架构中的下属多级单位）”的上下级从属关系，也容易因手工输入文本不一致导致同一单位出现多个拼写变体。
2. **用户核心身份字段混用，缺少独立“工号”字段**：当前数据库 `users` 表仅有 `username` 与 `display_name` 两个标识列，客户端登录页与账号页（`packages/client/ui-settings-account/src/client/locales.ts`）将 `username` 称为“用户名”、将 `display_name` 称为“账户名”，而管理后台（`packages/host/enterprise-server/admin-ui/src/pages/Login.tsx`、`Users.tsx`）又将 `username` 称为“工号”、将 `display_name` 称为“姓名”，导致**用户名（姓名）、账号名（登录名）、工号**三者概念混淆，无法同时独立记录员工的登录账号名、真实姓名与员工工号。
3. **批量导入仅支持纯文本 CSV，不支持标准 Excel（`.xlsx`）表格**：当前 `packages/host/enterprise-server/src/csv/user-csv.ts` 与 `UserImport.tsx` 仅支持 `.csv` 文件上传，企业人事与信息化管理员日常维护人员花名册均以 Excel（`.xlsx`）为准，手工转存 CSV 易出现编码乱码、前导零丢失（如工号 `00128` 变 `128`）与格式报错。
4. **模型权限颗粒度与企业管控诉求错位**：当前 `models.visibility` 为 `'all' | 'departments' | 'users'`，`model_grants` 按 `department`（纯文本部门名）或 `user` 授权，未按“公司（单位）”维度建立管控。实际运维中，管理员需要按**公司（单位）**为单位统一调配可用模型（例如最新上线的模型只开放给其中一部分下属单位使用），且明确要求**权限分配只按公司（单位）划分，不再往部门下细分**。
5. **客户端登录界面视觉过于朴素且主界面缺少涉密合规红线警示**：当前客户端登录遮罩（`EnterpriseLoginOverlay.tsx`）仅为纯素色底上的简易无品牌表单，尚未对齐企业内部统一的航空工业科技园区受控登录视觉（参考 `D:/Git Project/Deepseek Harness Kylin/login-ui/login-ui/`）；同时客户端顶部缺少常驻醒目的红色保密警示语 **“禁止处理、存储、传输涉密文件”**。

### 1.2 本期核心目标

1. **建立多级组织单位分级管理体系（`ORG`）**：支持本公司及下辖多级单位的树形维护；**全系统界面严格只展示单位名称本身，严禁出现“一级单位”、“二级单位”、“三级单位”等任何层级标识字样**；人员创建与归属统一采用**“公司（单位） - 部门”**两级结构。
2. **重构五要素用户档案与全栈文案对齐（`USR`）**：明确拆分并持久化 **用户名（姓名）、账号名（登录账号）、工号、公司（所属单位）、部门** 五项核心人员信息，统一客户端登录框、客户端“设置 → 账号”页与服务端管理后台的字段命名。
3. **支持离线自包含的 Excel（`.xlsx`）批量导入创建用户（`IMP`）**：支持标准 `.xlsx` 模板下载、拖拽上传预检、逐行错误定位与批量创建用户（同时保留 `.csv` 兼容与 `.xlsx` 用户名单导出）。
4. **落地纯“公司（单位）”维度的模型可用权限管控（`MDL`）**：移除按部门/个人细分的模型授权，收敛为**“全部单位可用（`all`）”**与**“指定公司/单位可用（`companies`）”**两档；同时支持**从“模型”视角勾选开放单位**以及**从“单位”视角直接调整该单位的可用模型**，网关发现与推理实时强鉴权生效。
5. **重构客户端航空受控风格登录界面并增加顶部常驻红色涉密提醒标识（`LGN` & `SEC`）**：严格按照 `login-ui` 参考设计改造客户端登录界面（全屏航空工业 2.5D 科技园区背景图 + 右侧悬浮白色圆角登录卡片 + 中航标志 + “机载Harness办公助手”主标题 + 橙色 `受控` 标签 + `#3370ff` 主按钮），并在客户端顶部常驻展示醒目红色字体标识 **“禁止处理、存储、传输涉密文件”**。

### 1.3 红线与不变约束

1. **分级展示零层级标签红线**：任何前端页面、下拉框、树节点、标签、表格列头、导入模板提示及客户端账号页，**只允许展示单位真实名称**，绝不允许拼接或渲染“二级单位”、“三级单位”、“下属三级”等层级称谓标签。
2. **模型权限零部门细分红线**：模型可用权限的最小且唯一组织分配粒度为**公司（单位）**，严禁在数据库新结构、API 或前端界面保留按“部门”细分的模型权限配置。
3. **100% 内网离线自包含（Air-gapped）与许可证合规**：新增 Excel 解析/生成能力必须在服务端/前端本地离线运行，零外网请求、零 CDN；任何新增 npm 依赖须采用宽松合规许可证（如 MIT），无已知未修复高危漏洞，并完整通过 `gen-third-party-notices`、`gen-dependency-catalog`、`verify-dsh-package-licenses`、`verify-package-dependencies` 门禁。
4. **安全基线与父仓隔离不回退**：一期/二期已落地的系统策略锁、沙箱隔离、客户端打包态环境变量剥离、管理员防自锁（保留至少一名活跃管理员）、密钥零明文回显全部保持不变；父仓库 `0.2.1-rc.5/` 全程禁止触碰。

---

## 2. 需求总览矩阵

| 编号 | 模块 | 需求名称 | 优先级 | 核心验收摘要 |
| --- | --- | --- | --- | --- |
| ORG-01 | 组织分级管理 | 多级单位树形建模与增删改排管理 | P0 | 支持本公司及下辖各级子单位树形维护（新建、重命名、移动上级、排序、带引用保护删除） |
| ORG-02 | 组织分级管理 | 纯单位名称展示规范（严禁层级标识） | P0 | 树形列表、级联/树选择器、表格、标签等全触点仅渲染单位名称，零“二级/三级单位”字样 |
| ORG-03 | 组织分级管理 | “公司 - 部门”两级人员组织归属与部门管理 | P0 | 每个单位下可维护所属部门列表；创建/编辑人员固定按“公司（任一单位节点）→ 部门”两级选择 |
| USR-01 | 用户档案体系 | 用户名、账号名、工号、公司、部门五要素建模 | P0 | `users` 表拆分 `username`（账号名，唯一）、`display_name`（用户名/姓名）、`employee_no`（工号，唯一）、`company_id`（所属单位）、`department_id`/`department`（所属部门） |
| USR-02 | 用户档案体系 | 管理后台用户列表、筛选、抽屉与登录文案统一 | P0 | 后台登录框与用户管理全界面统一采用“账号名 / 用户名 / 工号 / 公司 / 部门”规范术语，支持按单位树及工号检索 |
| USR-03 | 用户档案体系 | 客户端登录界面与“设置 → 账号”五要素同步适配 | P0 | 客户端登录页输入框文案对齐为“账号名”；“设置 → 账号”清晰展示用户名、账号名、工号、公司、部门（8 语种字典齐全） |
| IMP-01 | Excel 批量导入 | 标准 `.xlsx` 用户导入模板下载与离线解析预检 | P0 | 提供格式规范的 `.xlsx` 模板下载（工号列文本格式防丢零）；前端离线或服务端预检表头、必填项、重复账号名/工号与单位匹配状态 |
| IMP-02 | Excel 批量导入 | `.xlsx` 批量建户事务执行、行级诊断与名单导出 | P0 | 支持 `.xlsx`（兼容 `.csv`）批量创建用户、自动归档单位下属部门、精确到 Excel 行号的错误汇总，支持导出 `.xlsx` 用户名单 |
| MDL-01 | 模型单位权限 | 模型可见性收敛为“全部单位 / 指定公司（单位）” | P0 | 废除按部门（`departments`）和按个人（`users`）细分授权，仅保留 `all` 与 `companies`；上下级单位独立精确勾选授权 |
| MDL-02 | 模型单位权限 | “单位调模型 + 模型选单位”双视角后台配置交互 | P0 | 既可在模型编辑抽屉按单位树勾选可用公司，也可在组织单位管理页选中某单位直接调整该单位的可用模型列表 |
| MDL-03 | 模型单位权限 | 网关 `/v1/models` 与 `/v1/chat/completions` 按公司强鉴权 | P0 | 按用户所属 `company_id` 实时过滤模型目录并校验推理请求；权限收回即时返回 `403 model_not_allowed` 并在客户端刷新生效 |
| MIG-01 | 数据平滑升级 | SQLite Schema `v2 -> v3` 事务化无损迁移 | P0 | 存量单位文本自动归一建档、存量用户回填工号与 `company_id`、存量模型授权 fail-closed 安全收敛至单位维度 |
| LGN-01 | 客户端登录视觉 | 客户端登录界面按 `login-ui` 航空工业受控风格重构 | P0 | 全屏铺设中航科技园区背景图，右侧悬浮 420px 白卡，含中航圆标、“机载Harness办公助手”+橙色“受控”标签、副标题“智能研发与办公辅助平台”、40px 输入框与 `#3370ff` 主按钮 |
| LGN-02 | 登录单位选择 | 客户端登录界面新增“单位”下拉选择（默认空、普通用户必选、管理员免选） | P0 | 动态加载真实单位列表（仅纯单位名、支持搜索），默认选项为空；普通用户强制选择所属单位并在服务端校验匹配，管理员账号登录无需选择单位 |
| SEC-01 | 保密提醒标识 | 客户端主页面顶部无独立底色、字号放大的红色“禁止处理、存储、传输涉密文件”标识 | P0 | **登录页顶部不展示该文字**（保持纯净航空背景）；仅在客户端主页面顶部常驻展示透明无独立底色、`16px` 加粗红色字体“禁止处理、存储、传输涉密文件” |
| LGO-06 | 左上角品牌栏 | 左侧边栏顶部 Logo 旁“机载Harness办公助手”全缩放比例完整显示与风格统一 | P0 | 移除黑底版本号小条；调小字号并采用容器宽度自适应（`clamp` + `cqi`）与紧凑间距，禁止省略号截断，保证在任何缩放比例和侧栏宽度下完整显示“机载Harness办公助手” |

---

## 3. 详细功能与技术规格

### 3.1 模块一：多级组织单位分级管理与“公司 - 部门”架构（`ORG`）

#### 3.1.1 组织架构业务模型

1. **单位（公司）多级树（`companies` 表）**：
   - 企业组织树由若干“单位（公司）”节点通过父子关系（`parent_id`）构成，支持任意层级深度（如：集团总公司 → 专业子公司 → 下辖研究所/制造厂等现实中的多级下属单位）。
   - 核心字段建议：
     - `id`：带前缀的稳定主键（如 `cmp_<hex>`，`Branded<'EnterpriseCompanyId'>`）；
     - `name`：单位名称（非空、去首尾空白；同一父节点下名称唯一，或全局单位名称唯一以便 Excel 导入按单位名称无歧义定位——**推荐全局单位名称唯一**，若确有重名诉求则支持斜杠路径匹配，全局唯一对 Excel 导入和模型授权展示最清晰无歧义）；
     - `parent_id`：上级单位 `id`（顶层本公司/根单位为 `NULL`，外键引用 `companies(id)`）；
     - `sort_order`：同级展示排序权重（整数，默认 `0`）；
     - `created_at` / `updated_at`：Unix 毫秒时间戳。
   - **严禁层级标签（`ORG-02`）**：数据库不存储“一级/二级/三级”称谓，API 不返回任何级别标签，前端树形组件（Ant Design `Tree` / `TreeSelect`）仅依靠树形缩进与展开箭头表达上下级从属关系，节点文案**只显示 `name`（单位名称）**（必要时在管理页辅以该单位人数或可用模型数灰字徽标，绝不显示“二级单位”、“三级单位”字样）。

2. **人员归属“公司 - 部门”两级结构（`ORG-03`）**：
   - 无论某单位处于组织树的第几层，当它作为员工归属主体时，在人员信息中统一作为该员工的 **“公司”**（所属单位），员工在该单位内部归属于某个 **“部门”**，形成固定的 **“公司 - 部门”** 两级人员等级，不在部门下继续拆分科室/班组，也不把单位树路径塞进部门字段。
   - 每个单位（`company_id`）下维护其所属的部门集合（`departments` 表：`id` 如 `dept_<hex>`、`company_id`、`name`、`sort_order`、`created_at`、`updated_at`，同一 `company_id` 下 `name` 唯一）。
   - 单位重命名或部门重命名时，通过关联 ID（或在事务内同步冗余快照字段）确保旗下所有用户展示的“公司”、“部门”名称自动同步更新，且**完全不影响已按 `company_id` 绑定的模型可用权限**。

3. **组织管理操作约束**：
   - 支持新建顶层单位、在任意单位下“新建下属单位”、编辑单位名称、调整上级单位（服务端必须做树环路检测，禁止将节点移动到自身或其后代节点下）、调整同级排序。
   - 支持在选定单位下新建、重命名、删除部门（此外在新建/编辑用户或 Excel 批量导入时，若填写了某已存在单位下的新部门名称，支持在后台一键快捷创建或导入自动归档该单位部门，降低日常录入阻力）。
   - **删除保护**：当某单位仍存在下属子单位或仍关联有存量用户时，禁止直接删除该单位并返回明确业务提示（需先迁移或清理关联人员与下属单位）；当某部门仍关联有存量用户时，同样禁止直接删除该部门。

---

### 3.2 模块二：五要素用户档案体系与全栈登录/展示对齐（`USR`）

#### 3.2.1 用户核心字段定义（消除历史命名歧义）

全系统（数据库、服务端 API、管理后台 UI、Excel 导入模板、客户端登录页与设置页）严格统一以下五项核心业务字段定义：

| 标准中文名 | API / 领域字段名 | 数据库列名 | 约束与规则 | 用途说明 |
| --- | --- | --- | --- | --- |
| **账号名** | `username` | `username` | 必填，全局唯一，去除首尾空白，禁止空白字符 | 用户登录客户端及管理员登录运维后台的**唯一登录凭证标识**（如 `zhangsan`） |
| **用户名** | `displayName` | `display_name` | 必填，去除首尾空白 | 用户的真实姓名或展示名称（如 `张三`） |
| **工号** | `employeeNo` | `employee_no` | 必填，全局唯一，去除首尾空白，原样保留前导零文本 | 员工企业工号（如 `003821`、`AVIC-2049`），支持后台检索与身份核验 |
| **公司** | `companyId` + `company` | `company_id` | 必填，外键关联 `companies(id)` | 用户所属单位（对应分级树中的任一具体单位节点；也是**模型可用权限判定的唯一组织依据**） |
| **部门** | `departmentId` + `department` | `department_id` | 必填（内置系统引导管理员可归属默认部门），外键关联 `departments(id)` 且校验归属同一 `company_id` | 用户在所属公司（单位）下的具体部门，构成“公司 - 部门”两级人员定位 |

> 注：除上述五项人员档案要素外，既有的 `password`（初始/重置密码，scrypt 哈希存储）、`role`（`'user' | 'admin'`）、`status`（`'active' | 'disabled'`）、`mustChangePassword`、`failedAttempts`、`lockedUntil`、`tokenVersion` 保持原有安全语义不变。

#### 3.2.2 服务端认证协议与客户端展示适配（`USR-02` & `USR-03`）

1. **认证接口契约扩展**：
   - `POST /auth/login`、`POST /auth/refresh`、`POST /auth/change-password` 请求仍使用 `username`（账号名）+ `password` 登录（保持协议字段名 `username` 向后兼容）；响应体在既有 `{ userId, username, displayName, company, department, ... }` 基础上新增返回 `employeeNo: string`（以及可选 `companyId: string`）。
2. **客户端 `identity-enterprise` 与 `ui-settings-account` 适配**：
   - `packages/credentials/identity-enterprise/src/types.ts` 与 `protocol.ts`：`EnterpriseProfile` 增加 `readonly employeeNo: string`（若连接旧版服务端未返回则安全回退为空字符串 `''`，保证协议健壮）。
   - **客户端登录界面（`EnterpriseLoginOverlay.tsx` & `locales.ts`）**：将中文登录字段文案由原先易混淆的 `'用户名'` 更新为 **`'账号名'`**（对应错误提示同步为 `'账号名或密码错误'`），并同步补齐 `en` / `zh` / `ja` / `es` / `fr` / `de` / `ru` / `pt` 全部 8 语种字典（通过 `verify-client-ui-i18n` 与 `verify-locale-metadata` 门禁）。
   - **客户端“设置 → 账号”页（`EnterpriseAccountSection`）**：个人资料卡片按顺序清晰展示 5 行只读信息：**用户名**（`displayName`）、**账号名**（`username`）、**工号**（`employeeNo || '—'`）、**公司**（`company`，仅展示单位名称）、**部门**（`department || '—'`）。
3. **管理后台登录页与用户管理页对齐**：
   - 管理后台登录页（`admin-ui/src/pages/Login.tsx`）：登录表单第一项标签由“工号”统一改为 **“账号名”**（占位提示“请输入管理员账号名”）。
   - 管理后台用户列表与新建/编辑用户抽屉（`Users.tsx`）：
     - 表格列清晰展示：**账号名**、**用户名**、**工号**、**公司**（仅单位名称）、**部门**、角色、状态、创建时间与操作列；
     - 搜索框支持按 **账号名、用户名、工号** 实时过滤；筛选栏支持按左侧组织单位树（或单位 `TreeSelect`）及该单位下属部门联动筛选；
     - 新建/编辑用户抽屉中，“公司”使用单位分级树选择器（`TreeSelect`，只显示单位名称），选定“公司”后，“部门”下拉框联动加载该单位下的部门列表（并支持直接输入新部门名快捷创建）。

---

### 3.3 模块三：Excel（`.xlsx`）批量导入与导出创建用户（`IMP`）

#### 3.3.1 导入模板与字段规格（`IMP-01`）

1. **标准 Excel 模板下载**：
   - 在“批量导入用户”弹窗点击 **“下载 Excel 模板”**，直接生成并下载标准 `.xlsx` 文件（文件名：`用户批量导入模板.xlsx`）。
   - 模板首个工作表（如 `用户导入`）首行为规范表头，支持中文标准表头（同时兼容英文表头别名）：
     - `账号名`（兼容 `username`，必填）
     - `用户名`（兼容 `displayName` / `姓名`，必填）
     - `工号`（兼容 `employeeNo`，必填，模板单元格格式设为文本 `@` 以防止 Excel 自动吞掉工号前导零）
     - `公司`（兼容 `company`，必填，填写组织分级树中已创建的单位名称）
     - `部门`（兼容 `department`，必填，填写该单位下的部门名称）
     - `初始密码`（兼容 `password`，必填，至少 8 位；模板示例行自动填入随机合规密码示例）
   - 严禁在模板说明或表头中出现“二级单位/三级单位”字样，统一表述为“公司（填写单位名称）”。

#### 3.3.2 离线解析、前端预检与批量入库（`IMP-02`）

1. **离线技术实现与安全边界**：
   - 拖拽上传区支持 `.xlsx`（首选推荐）与 `.csv`（向下兼容）：`accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"`，单文件大小上限 `10 MB`，最大单次导入数据行数上限（如 `5,000` 行）与解压后原始字节数上限（如 `32 MB` 防 Zip Bomb 膨胀攻击）。
   - **依赖选型约束**：严禁引入停止维护且含已知原型污染/正则回溯漏洞的旧版社区 `xlsx`（`0.18.x`）；建议基于 Node.js 标准库 `node:zlib`（前端可用浏览器原生 `DecompressionStream` 或同构纯 TS 轻量 OOXML `sharedStrings.xml` + `sheet1.xml` + `[Content_Types].xml` 读写模块，或经过许可证与安全审计的 MIT 轻量库）实现零外网依赖的 `.xlsx` 读取与导出，确保正确处理共享字符串表（`s`）、内联字符串（`inlineStr`）、数值转文本（避免工号变成科学计数法或浮点数）及空行跳过。
2. **上传后预检机制**：
   - 管理员选定 `.xlsx` 文件后，先在弹窗表格内展示逐行预检结果（异常行置顶展示）：
     - 校验必填列是否为空；
     - 校验**账号名**是否与现有用户冲突或在当前表格内重复；
     - 校验**工号**是否与现有用户冲突或在当前表格内重复；
     - 校验**公司（单位名称）**是否已在组织分级树中存在：若填写的单位名称在组织树中不存在，预检明确标红提示“单位不存在，请先在组织分级中创建该单位”（防止因手误写错单位名而静默建出孤立错别字单位、导致后续企业单位模型权限匹配不上！）；若单位已存在而该单位下尚无此“部门”，预检标记为通过（可提示“将自动在该单位下归档新部门”）并在导入时自动创建该单位关联部门。
3. **服务端批量创建与错误报告**：
   - 服务端提供批量导入接口（如 `POST /admin/api/users/import`，支持解析上传的 `.xlsx` 二进制或经统一结构化校验的批量记录，服务端必须独立执行完整的字段、唯一性、单位存在性与密码哈希校验，绝不仅依赖前端预检）。
   - 导入采用逐行独立入库或清晰定位失败行机制：有效行创建为普通用户（`role: 'user'`，`mustChangePassword: true`），失败行精确返回 Excel 真实行号（如 `第 4 行`）、账号名、工号与中文错误原因（`账号名已存在`、`工号已存在`、`所属单位不存在`、`字段为空或格式无效`），并写入 `admin_audit_logs` 管理审计日志。
4. **用户名单导出升级**：
   - 用户管理页“导出当前结果 / 导出所选”升级支持导出标准 `.xlsx` 表格（包含列：账号名、用户名、工号、公司、部门、角色、状态、锁定至、待改密、创建时间、更新时间，工号列保持纯文本不丢前导零）。

---

### 3.4 模块四：按“公司（单位）”维度的模型可用权限管控（`MDL`）

#### 3.4.1 权限模型定义（只按公司划分，严禁向部门细分）

1. **可见范围（`visibility`）严格收敛为两档（`MDL-01`）**：
   - **`all`（全部单位可用）**：默认模式。模型处于 `online` 状态时，企业内所有单位的已认证活跃用户均可发现并调用。
   - **`companies`（指定单位可用）**：受限灰度/定向投放模式。管理员显式指定一个或多个公司（单位）ID（`companyIds: EnterpriseCompanyId[]`，至少选择 1 个单位，或在单位视角清空某模型全部单位时提示切换为离线/重选）；仅当登录用户所属的 `company_id` 位于该模型的授权单位集合中时，才允许发现和调用该模型。
   - **彻底移除部门与个人细分**：数据库中 `models.visibility` 的 `CHECK` 约束更新为 `CHECK (visibility IN ('all', 'companies'))`；`model_grants` 表结构更新为 `(model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, PRIMARY KEY (model_id, company_id)) STRICT`。后台模型编辑抽屉、模型列表筛选器与服务端接口中不再提供任何按“部门”或按“单用户”分配模型权限的选项。

2. **树形单位的授权判定规则（清晰无隐式越权）**：
   - 组织分级树中的每一个节点（无论是总公司，还是下辖的任一层级子单位）都是一个独立的单位实体（拥有独立的 `company_id`）。
   - 网关鉴权采用**精确集合成员判定**（`user.company_id IN model.grantedCompanyIds`），不做隐式父子继承推理——这样管理员可以实现任意精细组合（例如：最新模型只给集团本部和其中 3 家下属单位开放，其余 10 家下属单位不可用；或者只给某 2 家专业研究所开放，集团本部普通人员不开放）。
   - 为兼顾批量勾选效率，管理后台的单位树多选控件默认采用**父子节点独立勾选**（`checkStrictly`），同时可在树节点旁或工具栏提供**“含下属单位”一键勾选/取消辅助按钮**，辅助按钮仅在前端展开勾选对应子单位的 ID，最终提交和展示的始终是明确选中的单位列表，做到“操作省力、边界透明”。

#### 3.4.2 双视角管理后台交互设计（`MDL-02`）

延续二期 Ant Design v5 + `Modern Harbour`（`#1d5fd1` 海港蓝）工作台设计语言，在以下两个入口提供双向一致的权限配置体验：

1. **入口一：在“组织与用户”页面按【单位】调整可用模型（主推高频场景）**
   - 将原单一的“用户与组织”页升级为**左树右表**的经典现代商务工作台布局（窄屏自动折叠为顶部单位树抽屉/选择器）：
     - **左侧：组织单位分级树面板**（宽度约 `260px–280px`）：展示本公司及下辖各级单位树（**只显示单位名称，严禁任何“二级/三级单位”标签**），支持搜索单位名称、新建根单位/下属单位、重命名、排序、删除，以及管理选中单位下的“部门”标签列表。
     - **右侧上方：当前选中单位摘要栏 + “调整可用模型”按钮**：当管理员在左侧点击某个单位时，右侧展示该单位下属部门与人员列表，并在单位标题栏直观展示该单位当前可用的模型数量（如 `可用模型 4 个`），点击 **“调整可用模型”** 打开右侧抽屉（`Drawer`）：
       - 抽屉内清晰列出当前系统所有模型：
         - 对于 `visibility === 'all'` 的模型：显示“全部单位默认可用”标签（勾选框常亮只读，并附跳转链接方便如需改为部分单位可用时一键切至该模型配置）；
         - 对于 `visibility === 'companies'` 的定向模型（以及支持在此处将某模型快捷转为指定单位模式或开关本单位授权）：管理员可直接通过 Switch / Checkbox 勾选或取消该单位对各模型的可用权限，点击底部粘性“保存”按钮后，由后端事务更新该单位关联的 `model_grants` 记录并记录审计日志（`company.models.update`）。
2. **入口二：在“模型目录”页面按【模型】勾选开放单位（`Models.tsx` & `ModelDrawer.tsx`）**
   - 模型列表页“可见范围”筛选器更新为：`全部` / `全部单位可用` / `指定单位可用`；表格“可见范围”列展示 `全部单位` 或 `指定单位（N 个）`（悬停 Tooltip 列出具体单位名称，只显示单位名称）。
   - `ModelDrawer.tsx` 编辑抽屉“可见范围”单选框更新为 **`全部单位可用`** 与 **`指定单位可用`**；选中 `指定单位可用` 时，渲染单位分级树多选组件（`TreeSelect` 或内嵌可搜索 `Tree`，父子节点独立勾选 + 一键全选下级辅助），管理员可直观勾选允许使用该最新模型的那一部分单位。

#### 3.4.3 网关实时强鉴权与客户端联动（`MDL-03`）

1. **网关鉴权链路更新**：
   - `packages/host/enterprise-server/src/http/gateway-guard.ts` 与 `db/repository.ts#findGatewayAccount`：将读取用户 `department` 改为读取用户当前的 `company_id`（`companyId`）、`status` 与 `token_version`。
   - `GET /v1/models`（`listVisibleModels`）：仅返回 `status = 'online'` 且（`visibility = 'all'` 或 `model_grants` 存在 `(model.id, access.companyId)`）的模型列表。
   - `POST /v1/chat/completions`（`findVisibleUpstreamModel` / `ProxyService`）：每次推理请求均实时按 `access.companyId` 核验目标模型权限；一旦管理员在后台移除了某单位对某模型的可用权限，该单位用户的下一次推理请求立即被网关拒绝并返回 `403`（错误码 `model_not_allowed`），绝不因 Access Token 尚未过期而产生权限滞后。
   - **人员调动实时联动**：当管理员在后台将某用户的所属“公司”从 A 单位调整为 B 单位并保存后，由于网关按 `userId` 实时查询数据库中的最新 `company_id`，该用户的可用模型集合立即切换为 B 单位的授权模型集合。
2. **客户端无感同步**：
   - 客户端 `dsh-llm-intranet-sync` 的网关响应解析与按用户缓存无需改动底层协议：当某单位模型权限变更后，客户端定时刷新、重新聚焦或手动点击刷新后，自动展示该单位最新的可用模型列表；若用户先前选中的模型已被管理员对该单位收回权限，客户端自动清空失效的模型选择并提示重选（延续一期既有安全语义）。

---

### 3.5 模块五：SQLite 数据库 `v2 -> v3` 平滑迁移规范（`MIG-01`）

`packages/host/enterprise-server/src/db/schema.ts` 将 `ENTERPRISE_SERVER_SCHEMA_VERSION` 由 `2` 升级至 **`3`**，必须同时支持全新库初始化（`version === 0`）以及从 `v1`、`v2` 存量库的单事务无损自动迁移（`v1 -> v2 -> v3` 链式或统一在单写事务内升级至 `v3`，失败自动回滚）：

1. **新建组织与部门表**：创建 `companies` STRICT 表与 `departments` STRICT 表（带 `parent_id`、`company_id` 索引与唯一约束）。
2. **存量单位与部门自动归一建档**：
   - 扫描存量 `users` 表中所有非空 `trim(company)` 值，按去重排序自动插入 `companies` 表作为初始顶层单位节点；若存量库中存在 `company = ''` 的账号（例如 `seedEnterpriseDb` 创建的初始 `admin`），自动创建或复用默认本部单位（如 `'系统管理本部'` 或 `'默认单位'`）予以关联，保证 `users.company_id` 100% 非空且外键合法；
   - 扫描存量 `users` 表中的 `(company_id, trim(department))`，为非空部门在对应 `company_id` 下创建 `departments` 记录（空部门同样归入该单位下的 `'默认部门'`，确保“公司 - 部门”结构完整一致）。
3. **存量用户回填 `employee_no`、`company_id`、`department_id`**：
   - 重建 `users` STRICT 表（新增 `employee_no TEXT NOT NULL UNIQUE`、`company_id TEXT NOT NULL REFERENCES companies(id)`、`department_id TEXT NOT NULL REFERENCES departments(id)`）；
   - 存量用户迁移时，`employee_no` 默认回填为该用户原有的 `username`（天然满足非空与全局唯一，管理员升级后可在后台编辑或导入校准真实工号）；全新库 `seedEnterpriseDb` 初始化引导管理员时，`username` 为配置的管理员账号名，`employee_no` 默认设为该账号名（如 `admin`），归属自动初始化的默认根单位与默认管理部门，管理员首次登录后可在组织管理中直接将该初始根单位重命名为企业正式总公司名称。
4. **存量模型授权向“公司（单位）”维度安全收敛（Fail-Closed）**：
   - 重建 `models` STRICT 表（`visibility TEXT NOT NULL CHECK (visibility IN ('all', 'companies'))`）与 `model_grants` STRICT 表（`(model_id, company_id)`）；
   - 原 `visibility = 'all'` 的模型保持 `visibility = 'all'`；
   - 原 `visibility = 'departments'` 的模型：通过存量 `users` 表反查拥有该 `department` 的用户所属 `company_id` 集合并去重写入新 `model_grants`，将 `visibility` 转为 `'companies'`；
   - 原 `visibility = 'users'` 的模型：反查被授权 `user_id` 所属的 `company_id` 集合并去重写入新 `model_grants`，将 `visibility` 转为 `'companies'`；
   - **安全兜底（Fail-Closed）**：若某个原受限模型（`departments` 或 `users`）在迁移反查时找不到任何匹配的 `company_id`（例如原授权部门名无任何存量用户），**严禁将其放大为 `'all'`**，必须将其转为 `status = 'offline'`（或保留合法占位状态并在审计/启动日志提示管理员重新指定单位），确保升级过程零越权暴露。

---

### 3.6 模块六：客户端航空受控风格登录界面重构与顶部常驻红色涉密提醒标识（`LGN-01` & `SEC-01`）

#### 3.6.1 参考源分析与需求清洗结论（源自根目录 `login-ui/login-ui/`）

经对根目录参考工程 `D:/Git Project/Deepseek Harness Kylin/login-ui/login-ui/` 的组件源码（`LoginLayout.vue`、`LoginContainer.vue`、`DemoBrandLogo.vue`、`LogoIcon.vue`、`App.vue`、`style.css`）与图像资产（`public/zhonghang-login-images.png`、`public/zhonghang-logo.png`）核验清洗，确立以下吸收与清洗边界：

1. **直接吸收复刻的视觉资产与布局语言**：
   - **全屏航空工业背景图（`zhonghang-login-images.png`）**：该图为 2.5D 等距视角中国航空工业（AVIC / 航空工业）深海蓝紫科技园区全幅插画，画面内不含任何其他软件产品名称，与本客户端完全契合。实施时使用 `sharp` 将其转换为高质量静态资源（如高画质 WebP 或优化 PNG，控制体积在数百 KB 内）纳入 `packages/client/ui-settings-account/src/client/assets/` 离线打包。
   - **居右悬浮明亮白卡布局（`LoginLayout`）**：全屏背景容器之上，右侧悬浮白色圆角登录卡片（宽屏 `margin: auto 10% auto auto`，窄屏 `< 768px` 自动居中 `margin: auto`；宽度 `min(420px, calc(100vw - 48px))`，纯白底色 `#ffffff`，圆角 `8px`，内边距 `28px 30px 30px`，阴影 `0 12px 38px rgba(18, 32, 56, 0.26)`；即使客户端处于深色主题，登录卡片内部仍锁定明亮白底 `#ffffff` 与深灰黑文字 `#1f2329`，防止暗色背景与深蓝插画混色失真）。
   - **品牌头部组合 + `受控` 标签 + 副标题（`LoginContainer` + `DemoBrandLogo`）**：
     - 第一行居中品牌栏（间距 `8px`，下边距 `12px`）：左侧 `34px` 中航圆形标志（复用高清 `avic-logo.png` 或 `zhonghang-logo.png`）+ 中间 `24px` 加粗主标题 **`机载Harness办公助手`**（`font-weight: 600`，`#1f2329`）+ 右侧橙色 **`受控`** 安全等级胶囊标签（复刻 `el-tag--warning` 风格：文字色 `#d48806` / `#b88230`、浅橙底色 `#fdf6ec`、细边框 `1px solid #fecd85`、圆角 `4px`、字号 `12px`、内边距 `2px 7px`）；
     - 第二行居中副标题（下边距 `28px–30px`，字号 `16px`，`font-weight: 500`，颜色 `#2f3a4c`）：精确固定为 **`智能研发与办公辅助平台`**（去掉“企业内网”前缀，8 语种字典同步更新，如英文 `Intelligent R&D and Office Assistant Platform`）。
   - **表单与单位下拉选择规格（`LGN-01` & `LGN-02`，对齐 `App.vue` 真实业务化改造）**：
     - 表单区左对齐标题 `h2`：**`账号登录`**（`20px`，`font-weight: 500`，`#1f2329`，下边距 `20px`；首次登录强制改密态 `status === 'password-change-required'` 同卡片切换为 **`修改密码`**）；
     - 登录表单包含 3 项 `40px` 高圆角控件（边框 `1px solid rgba(31, 35, 41, 0.15)`，聚焦高亮 `#3370ff`）：
       1. **账号名**输入框（占位提示“请输入账号名”）；
       2. **密码**输入框（占位提示“请输入密码”，支持密码显隐切换按钮）；
       3. **单位**可搜索下拉选择框（`LGN-02`）：
          - **真实数据源与零层级字样**：从服务端新增公开接口 `GET /auth/companies` 动态获取组织分级树中的全部单位列表 `Array<{ id, name }>`（仅显示纯单位名称，严禁任何“二级/三级单位”字样），支持输入关键字搜索过滤单位；
          - **默认值为空**：进入登录页时默认未选中任何单位（值为 `''`），显示灰色占位提示 **`请选择单位`**（严禁默认预选第一个单位）；
          - **普通用户强制选择 + 管理员免选机制**：当输入的账号名为内置管理员（如 `admin`）时，前端自动清空并置灰禁用单位下拉框（占位提示“管理员登录无需选择单位”）；服务端 `POST /auth/login` 在验证账号密码通过后执行角色分支校验——若 `user.role === 'admin'`（含任何自定义账号名的管理员），**无需选择单位直接放行登录**；若 `user.role === 'user'`（普通用户），**强制要求提交非空 `companyId` 且必须与该账号数据库归属的 `users.company_id` 完全一致**（未选单位返回 `400 company_required` 并在前端提示“请选择单位”；密码正确但所选单位与账号实际归属单位不匹配返回 `company_mismatch` 并提示“所选单位与账号所属单位不匹配”，且不计入密码错误锁定次数；密码错误时优先返回统一 `invalid_credentials` 防止枚举探测）；
     - 全宽主提交按钮（`width: 100%`，高度 `40px`，背景主色 `#3370ff`，悬停 `#5b8eff`，按下 `#295acc`，圆角 `6px`，字号 `16px`，白色居中文字“登录” / “登录中…” / “修改密码”）；
     - 卡片底部辅助说明（`margin-top: 16px`，左对齐，`13px`，次要灰字 `#646a73`）：**`如有疑问请联系系统管理员`**。

2. **明确清洗剔除的参考工程冗余项（严禁照搬）**：
   - **剔除异名文案**：原参考工程中的 `航空RAG工作助手`、`AVIC Onboard RAG Work Assistant` 全部清洗为本产品正式名称 **`机载Harness办公助手`**；
   - **剔除前端硬编码假单位数据**：单位下拉框必须连接服务端真实组织单位数据，禁止硬编码 `演示公司` 等静态假数据；
   - **剔除私人手机号与异构框架依赖**：原 `App.vue` 底部的个人手机号 `孙经理 18237373220` 必须剔除并替换为通用管理员提示；严禁在 React 客户端中引入 Vue / Element Plus 或 `5.25 MB` 未裁剪字体文件（字体栈使用 `'PingFang SC', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif` 兼容银河麒麟与 Windows，确保零冗余通过 `verify-client-packages`）。

#### 3.6.2 客户端主页面顶部常驻红色涉密提醒标识规格（`SEC-01`）

1. **展示范围边界（登录页不展示，仅主页面顶部展示）**：
   - **客户端登录页不展示顶部红字**：未登录及首次强制改密态的客户端登录界面（`EnterpriseLoginOverlay.tsx` / `OnboardingSurface.tsx`）**不渲染任何顶部涉密警示横幅或文字**，严格保持与 `login-ui` 参考工程一致的纯净全屏航空工业背景图与右侧悬浮白卡。
   - **主页面常驻不可关闭**：登录进入客户端主界面后，在主页面顶部常驻展示简体中文 **`禁止处理、存储、传输涉密文件`**（其余 7 语种提供准确翻译并通过 `verify-client-ui-i18n` 与 `verify-locale-metadata`），不设关闭按钮。

2. **客户端主页面顶部挂载位置与视觉样式（`packages/client/ui-layout/src/client/AppFrame.tsx`）**：
   - **挂载位置**：挂载于客户端主工作区顶层（`AppFrame.tsx` 的 `CenterColumn` 顶部、`MainPanel` 正上方作为固定顶栏 `flex-shrink: 0`），确保新建会话起始页（`EmptyHero`）、长对话消息滚动过程及全局主面板最上方始终固定可见，且不破坏左侧栏顶部横版中航机载 Logo 对齐与列宽拖拽手柄（`DragHandle`），兼容桌面窗口标题栏与窄屏抽屉展开按钮安全间距。
   - **无独立背景配色 + 字号调大（核心视觉约束）**：
     - **严禁单独设置异色背景条或底边框**：容器必须采用 `background: transparent`、`border: none`（无浅红/粉色底色块、无分隔边框线），直接干净地融合在客户端主页面原本的顶层基底背景色（`--dsw-alias-bg-base`）之上；
     - **字号调大且醒目清晰**：字体大小由 `13px` 调大至 **`16px`**（`font-size: 16px`，`font-weight: 600`，`line-height: 24px`，顶栏高度约 `38px`–`40px`，水平居中对齐，字间距 `0.03em`）；亮色主题采用纯正醒目的红色字体 `#dc2626`（或 `#e02424`），暗色主题采用高可读红色字体 `#ff4d4f`（或 `#f87171`）。

#### 3.6.3 客户端左上角侧边栏品牌名“机载Harness办公助手”字体颜色与格式对齐（`LGO-06`）

1. **现状问题定位**：
   - 在 `packages/client/ui-sidebar/src/client/SidebarRoot.tsx` 与 `SidebarRoot.module.css` 中，非 `official` 构建触发了上游遗留的 `.localBuildBrand` 双行诊断徽标：在左侧 `#0080cc` 蓝色横版“中航机载”Logo 右侧紧贴渲染了 `12px` 纯黑色粗体小字 `机载Harness办公助手` 以及一条 `height: 10px`、`font-size: 6px` 的实心纯黑底白字版本号膏药条（`.buildVersion`），造成色彩割裂、双行发黑拥挤且与界面风格不符；同时 `official` 构建下 `OfficialBrandName` 返回 `null`，导致不同构建模式品牌栏展示不一致。
2. **统一排版格式与色彩规范（`packages/client/ui-sidebar` & `packages/client/ui-brand-official`）**：
   - **移除左上角黑底版本号调试小条**：彻底移除左上角品牌栏下方的 `.buildVersion` 黑色实心底版本号条与双行堆叠结构（版本信息归口于“关于”面板与诊断页展示），释放品牌栏垂直呼吸空间。
   - **单行全完整显示 + 自适应字号（核心防截断约束）**：展开态侧边栏（最小 `264px`、默认 `280px` 宽）顶部 `.logoRow` 采用 `[横版中航机载 Logo] | [机载Harness办公助手]` 单行水平垂直居中结构，**必须保证在任何窗口/系统 DPI 缩放比例（100%–200%）、客户端字号档位及侧边栏最小宽度下，均 100% 完整显示“机载Harness办公助手”全部字符，严禁出现省略号（`…`）或半字裁切**：
     - 收紧横向像素占用：左侧横版 `avic-airborne-logo.png` 高度调至精巧清晰的 `20px`（等比宽约 `65px`），`.logoRow` 左内边距收紧为 `4px`、右侧与收起按钮间距 `4px`，中间 `1px × 13px` 垂直细分隔线（`background: var(--dsw-alias-border-l2)`）左右间距收紧为 `6px`，为右侧文字释放 `134px–150px+` 充裕净宽；
     - 调小字号并启用容器宽度自适应：为 `.brand` 开启 `container-type: inline-size`，右侧 **`机载Harness办公助手`** 采用绝对像素自适应字号 **`font-size: clamp(11px, 5.2cqi, 12.5px)`**（不受根字号放大挤占）、`font-weight: 500`、`line-height: 18px`、`letter-spacing: 0`、`white-space: nowrap`（移除 `text-overflow: ellipsis` 截断，以实测 `scrollWidth <= clientWidth` 保证全部 9 个字符完整可见）；
     - **字体颜色与全构建统一**：亮色主题采用与左侧 `#0080cc` 中航机载标志同源融合的沉稳航空深海蓝（`color-mix(in srgb, #0080cc 35%, var(--dsw-alias-label-primary-bluish))` / `#14447a`），暗色主题切换为 `var(--dsw-alias-label-primary-bluish)`；`official` 与 `local` 构建表现完全一致。

---

## 4. 管理后台 API 变更建议清单

在 `packages/host/enterprise-server/src/http/admin-routes.ts` 现有 `/admin/api/*` 路由体系下扩展与升级（所有写操作均接入 `AdminAuditRecorder` 记录结构化中文审计摘要）：

1. **组织单位与部门接口（新增）**：
   - `GET /admin/api/org/tree`（或 `GET /admin/api/companies`）：返回完整单位树（含每个单位的下属部门列表、直接关联用户数、以及该单位当前定向授权的模型 ID 列表，**不返回任何层级称谓字段**）。
   - `POST /admin/api/companies`：新建顶层单位或下属单位（`{ name, parentId?: string | null, sortOrder?: number }`）。
   - `PATCH /admin/api/companies/:id`：重命名单位、调整上级单位（含防环校验）或调整排序。
   - `DELETE /admin/api/companies/:id`：删除空单位（若含子单位或关联用户则返回 `409 company_in_use`）。
   - `PUT /admin/api/companies/:id/models`：从**单位视角**批量设置该单位被授权使用的受限模型集合（`{ modelIds: string[] }`，对 `visibility = 'companies'` 的模型增删 `(modelId, companyId)` 授权；支持可选对勾选的某模型切换或校验，单事务原子提交）。
   - `POST /admin/api/companies/:id/departments`、`PATCH /admin/api/departments/:id`、`DELETE /admin/api/departments/:id`：维护某单位下属部门（删除含关联用户的部门返回 `409 department_in_use`）。
2. **用户与 Excel 批量导入接口（升级）**：
   - `GET /admin/api/users`：返回用户列表，每条记录包含 `{ id, username, displayName, employeeNo, companyId, company, departmentId, department, role, status, mustChangePassword, failedAttempts, lockedUntil, createdAt, updatedAt }`，支持按 `search`（匹配账号名/用户名/工号/单位/部门）、`companyId`、`departmentId` 过滤。
   - `POST /admin/api/users` & `PATCH /admin/api/users/:id`：支持提交 `username`（创建时）、`displayName`、`employeeNo`、`companyId`、`departmentId`（或同事务在指定 `companyId` 下按 `departmentName` 自动建档关联）；当 `username` 冲突返回 `409 username_taken`，当 `employeeNo` 冲突返回 `409 employee_no_taken`。
   - `POST /admin/api/users/import`：支持上传 `.xlsx`（如 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` 二进制流或统一 JSON 批量行载荷）及兼容 `.csv`，返回 `{ created, failed, errors: Array<{ line, username, employeeNo, code, field? }> }`。
3. **模型管理接口（升级）**：
   - `GET /admin/api/models`、`POST /admin/api/models`、`PATCH /admin/api/models/:id`：`visibility` 仅接受 `'all' | 'companies'`；当 `visibility === 'companies'` 时，`grants` 为非空 `EnterpriseCompanyId[]`（服务端校验所有 `companyId` 在 `companies` 表中真实存在，响应可附带 `grantedCompanies: Array<{ id, name }>` 便于前端直接渲染单位名）。

---

## 5. 验收测试与静态门禁清单

### 5.1 核心功能与边界验收用例

1. **分级树与零层级字样验收**：
   - 创建“总公司 → 下属子公司 A → 下辖研究所 A1 / 制造厂 A2”三级及以上单位结构，检查组织树、用户编辑抽屉、Excel 导入弹窗、模型授权抽屉、模型列表 Tooltip 及客户端“设置 → 账号”页，确认**全程只显示单位名称本身，无任何“一级/二级/三级单位”字样**；
   - 验证将父单位移动到自身子孙节点下时被服务端拒绝（防环）；验证删除含子单位或含用户的单位时被安全拦截；验证重命名某三级单位后，该单位员工的所属公司展示与模型权限保持无缝生效。
2. **“公司 - 部门”与五要素用户验收**：
   - 创建用户时选择任一下属单位作为“公司”并选择该单位下的“部门”，分别录入不同的 `账号名`（如 `li.ming`）、`用户名`（如 `李明`）、`工号`（如 `009527`）；
   - 验证账号名重复、工号重复均被准确拦截并给出区分提示；
   - 使用账号名 `li.ming` 登录企业版客户端，确认客户端登录页标签为“账号名”，登录后“设置 → 账号”页准确展示用户名 `李明`、账号名 `li.ming`、工号 `009527`、公司与部门。
3. **Excel（`.xlsx`）批量导入导出验收**：
   - 下载标准 `.xlsx` 导入模板，填入包含带前导零工号（如 `00102`）、多级下属单位名称、新部门名称、重复工号异常行、不存在单位异常行的测试数据并上传；
   - 验证前端预检准确标出重复工号与不存在单位的行号，有效行成功导入且工号前导零 `00102` 完整保留，对应单位下的新部门自动归档创建；验证导出 `.xlsx` 名单字段完整。
4. **按公司（单位）分配模型权限闭环验收**：
   - 创建新模型 `deepseek-r1-latest`，设为 `指定单位可用（companies）`，仅勾选“下辖研究所 A1”与“子公司 B”，不勾选“制造厂 A2”；
   - 验证“下辖研究所 A1”员工调用 `GET /v1/models` 可见该模型且 `POST /v1/chat/completions` 正常推理；“制造厂 A2”员工调用 `GET /v1/models` 不可见该模型，直接携带该模型 ID 请求 `/v1/chat/completions` 被拦截返回 `403 model_not_allowed`；
   - 在后台“组织与用户”左侧点击“制造厂 A2”→“调整可用模型”，打开 `deepseek-r1-latest` 开关并保存，验证“制造厂 A2”员工无需重启服务即可拉取并调用该模型；再关闭开关后立即恢复拦截；
   - 确认全界面与接口已彻底移除按“部门”细分模型权限的入口。
5. **数据库 `v1 -> v2 -> v3` 迁移回归测试**：
   - 构造包含存量用户及 `all` / `departments` / `users` 三种历史模型授权的真实 `v1` 与 `v2` SQLite 数据库，通过 `openEnterpriseDb` 自动升级至 `v3`，验证所有存量账号可正常登录、单位与部门正确归档、历史受限模型 fail-closed 安全收敛至单位维度。
6. **客户端航空受控登录界面（含强制单位选择）、顶部红色涉密提醒与左上角品牌名全缩放显示验收**：
   - 启动未登录态客户端，确认全屏渲染中航科技园区 2.5D 背景图与右侧悬浮白卡（无顶部红字），卡片头部展示中航圆标 + **“机载Harness办公助手”** + 橙色 **“受控”** 标签，下方副标题精确为 **“智能研发与办公辅助平台”**；
   - 确认登录表单含 **“单位”可搜索下拉框且默认选项为空**：普通用户不选单位无法通过登录（提示选择单位），选错单位提示不匹配，选对所属单位正常登录；管理员账号（`admin` 及其他 `role = 'admin'` 账号）**无需选择单位即可直接登录**；
   - 确认登录后的客户端主页面顶部常驻展示 **无独立背景配色、无底边框、`16px` 加粗红色字体** 的 **“禁止处理、存储、传输涉密文件”**；
   - 确认客户端左上角侧边栏在默认宽度、最小拖拽宽度（`264px`）及不同页面/DPI 缩放比例下，**100% 完整无截断地显示“机载Harness办公助手”全部字符**（`scrollWidth <= clientWidth`，无省略号）。

### 5.2 仓库门禁要求

实施完成后必须在 `enterprise/` 下跑通以下全套门禁与测试套件：

- 编译与类型检查：`pnpm run build`（含 `admin-ui` 离线构建输出至 `static/`）、`pnpm run typecheck`、`pnpm run lint`（0 errors / 0 warnings）；
- 仓库一致性静态门禁：`verify-client-ui-i18n`、`verify-locale-metadata`、`verify-client-packages`、`verify-third-party-notices`、`verify-dependency-catalog`、`verify-package-dependencies`、`verify-dsh-package-licenses`、`verify-default-product-isolation`、`verify-enterprise-embed`、`verify-translation-pairing`、`verify-md-wrap`、`verify-md-links`、`verify-repository-references`；
- 自动化测试与 E2E：`packages/host/enterprise-server` 单元与集成测试（含 `.xlsx` 解析、组织树防环、`v2 -> v3` 迁移、按公司模型鉴权、Playwright 管理后台离线无外网请求 E2E）、`packages/credentials/identity-enterprise`、`packages/client/ui-settings-account` 及客户端登录端到端测试。
