# 卡片改动 —— model-access

## ADDED: 决定

### 2026-11-20 首次登录不预设模型，按用户记住上次选择

首次登录不选中任何模型，由用户自己选；后台不设默认模型，安装包不内嵌默认模型，base 组合不再写死 `deepseek-official`/`deepseek-flash`；所选模型下线后清空选择并提示重选（Q49，R50、R52；取代 Q12 的"后台默认 → 内嵌默认 → 列表第一项"）。上次选择的模型按用户记住，不再写进共用的 profile 配置（Q13，R51）。状态：已定，待实现

## MODIFIED: 决定

### 现行代码（无对应决策记录） 默认模型必填，自动初始化写死 deepseek-account

`agent-default-model` 的 `provider`、`model` 是必填 Config，不会自动挑选；`initializeDefaultModel` 只认 `deepseek-account`，且只在 `hasProviderApiKey` 为假时执行（`packages/api/session-controller/src/index.ts:322-333`，`src/catalog.ts:98-112`）。保存经 `configEditor.edit` 串行执行，没有 entry 或 editor 时不保存，`selectModel` 不等保存完成。状态：企业版由「2026-11-19 默认模型由后台指定，按用户记住上次选择」代替
