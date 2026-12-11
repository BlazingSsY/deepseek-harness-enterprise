# Enterprise edition

English | [中文](README.zh.md)

The enterprise edition uses the 0.2.2-rc.1 application baseline. Read the [product requirements](docs/kylin/PRD-dsh-kylin-enterprise.md) and [module designs](.combo/requirements/DRAFT-20261119-enterprise-login-models/).

<a id="run"></a>

<a id="run-from-source"></a>

## Run from source

Run `pnpm install --frozen-lockfile` in this directory, then `pnpm run build`. See the [development guide](docs/development.md). The upstream project overview and safety notice are not part of this repository: a checkout that carries the parent workspace reads them from `../official-docs/README.md` and `../official-docs/SAFETY.md`.

After building, run `pnpm dsh web` to start this edition’s Web interface.
