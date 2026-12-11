# 企业定制版

[English](README.md) | 中文

企业版基于应用版本 0.2.2-rc.1 开发。产品范围见[企业版 PRD](docs/kylin/PRD-dsh-kylin-enterprise.md)，模块划分和实施设计见[设计文档](.combo/requirements/DRAFT-20261119-enterprise-login-models/)。

<a id="run"></a>

<a id="run-from-source"></a>

## 从源码运行

在本目录执行 `pnpm install --frozen-lockfile` 安装此版本的依赖，再运行 `pnpm run build`。参见[开发指南](docs/development.zh.md)。上游项目说明与安全须知不属于本仓库：携带父级工作区的检出可从 `../official-docs/README.md` 与 `../official-docs/SAFETY.md` 读取。

构建完成后，执行 `pnpm dsh web` 启动此版本的 Web 界面。
