# 企业网关 IP 直连部署指南（10.128.4.9:30098）

内网企业部署的服务端网关由域名访问（`https://harness.jz/v1`）回归固定 IP+端口直连：客户端内嵌 `https://10.128.4.9:30098/v1` 与 `https://10.128.4.9:30098/auth`，服务端去除 Nginx 反向代理与 DNS 配置，精简为 `dsh-enterprise-server` 单容器原生 HTTPS 部署。本文面向内网运维与管理员，覆盖 TLS、单容器部署、离线镜像包交付、存量客户端迁移与故障排查；需求背景见[一期 PRD](PRD-dsh-kylin-enterprise.md)与[二期 PRD](PRD-dsh-kylin-enterprise-phase2.md)。

## 客户端与网关地址

- 客户端打包内嵌值：`authBase` 为 `https://10.128.4.9:30098/auth`，`gatewayBase` 为 `https://10.128.4.9:30098/v1`；地址为显式 IP+端口，不依赖任何 DNS 名称，`enterprise.json` 中的 IP 字面量合法。
- 地址仍须满足内嵌校验规则：HTTPS、无用户信息、无查询参数、无片段；打包输入方式见[发布说明](../kylin-releases.zh.md)。
- 服务端路由与 Host 头无关；`/auth`、`/v1`、`/admin`、`/healthz` 路由不变。

## TLS 证书

- 服务端证书沿用既有内网根 CA 签发的 `server.crt`：`subjectAltName` 已包含 `IP:10.128.4.9`，客户端以 `https://10.128.4.9:30098` 直连时按 IP SAN 校验，信任链不断裂；若证书同时保留 `DNS:harness.jz` SAN，不影响直连校验，仅供历史域名客户端过渡使用。
- 建议有效期 3650 天（或 1095 天），`keyUsage` 为 `digitalSignature, keyEncipherment`，`extendedKeyUsage` 为 `serverAuth`。
- 已信任该根 CA（`ca.pem`）的存量客户端无需重新分发任何信任材料；用根 CA 私钥签新证书即可平滑替换（新证书的 SAN 必须继续包含 `IP:10.128.4.9`）。
- 私钥 `server.key` 部署到服务器后设置 `chmod 600`（公钥证书 `server.crt` 与 `ca.pem` 保持 `chmod 644`）；私钥与根 CA 私钥不入仓库、不打进客户端包。

## 单容器原生 HTTPS 接入与 SSE 无缓冲

部署形态只有一个容器：`dsh-enterprise-server` 自行以原生 TLS 监听并通过宿主机端口映射对外提供 `https://10.128.4.9:30098`（默认绑定 `0.0.0.0:30098`，生产多网卡机器可通过 `DSH_PUBLISH_BIND_IP=10.128.4.9` 精确绑定内网网卡），没有反向代理、没有 DNS 名称。

- 服务端加载既有证书启用原生 TLS：`DSH_ENTERPRISE_TLS_CERT=/certs/server.crt`、`DSH_ENTERPRISE_TLS_KEY=/certs/server.key`（容器内挂载路径，对应宿主机部署目录中的 `./server.crt`、`./server.key`）；`WebServer.Config` 拒绝 `0.0.0.0`/`::` 通配地址，容器内 `DSH_ENTERPRISE_HOST=auto` 由入口脚本优先解析默认路由网卡的显式 IPv4，宿主机侧经 docker compose 端口映射 `"${DSH_PUBLISH_BIND_IP:-0.0.0.0}:${DSH_PUBLISH_PORT:-30098}:18088"` 发布。
- 服务端对非回环监听地址强制 TLS（明文 HTTP 只允许回环地址），因此对外发布的这一跳始终是 HTTPS，客户端用 `ca.pem` 校验 `IP:10.128.4.9` SAN。
- 流式推理（SSE）不经任何代理，服务端自身对流式响应禁用缓冲并输出 `X-Accel-Buffering: no` 头，长连接读超时由 `DSH_ENTERPRISE_UPSTREAM_TIMEOUT_MS`（默认 600000 ms）保证，逐段出字不受中间层影响。

## 纯内网离线 Docker 镜像包部署（推荐，零外网依赖）

面向完全无外网的部署机器：把 `enterprise-server` 单容器打成一份离线镜像包整体交付；目标机只需安装 Docker，无需 `docker pull`、`npm install` 或任何公网访问，也不需要配置任何 DNS 或 hosts。

离线包内容（目录结构示例）：

```text
offline-bundle/
├── images/
│   └── dsh-enterprise-server-0.1.1-amd64.tar  # node:24-slim + 预构建 enterprise-server 与管理后台 static/
├── IMAGES_MANIFEST.json            # 镜像名、tag、digest 清单
├── SHA256SUMS.txt                  # 全包校验和
├── docker-compose.yml              # 单容器原生 HTTPS，默认发布 0.0.0.0:30098（可设 DSH_PUBLISH_BIND_IP=10.128.4.9），SQLite 持久化
├── enterprise-server.env           # 容器环境变量（引导密码经环境变量注入，不改此文件）
├── server.crt / server.key / ca.pem  # 既有证书（SAN 含 IP:10.128.4.9）与内网根 CA（随包交付，不含 ca.key）
├── register-client-key.mjs         # 客户端内置 key 配对注册脚本副本（镜像内 /app/register-client-key.mjs 已内置）
└── load-and-deploy.sh              # 一键离线部署脚本
```

`docker-compose.yml` 要点：单个 `enterprise-server` 容器（镜像 `dsh-enterprise-server:0.1.1-offline`，基于 `node:24-slim`），挂载 `./server.crt`、`./server.key`、`./ca.pem` 至 `/certs/`，在容器内以原生 TLS 监听 18088（服务端对非回环监听地址强制 TLS），并通过 `ports: "${DSH_PUBLISH_BIND_IP:-0.0.0.0}:${DSH_PUBLISH_PORT:-30098}:18088"` 发布到宿主机（默认绑定 `0.0.0.0:30098` 便于任意环境直接拉起，生产多网卡服务器可设置 `DSH_PUBLISH_BIND_IP=10.128.4.9` 精确绑定内网网卡）；入口脚本优先把容器默认路由网卡的非通配 IPv4 写入监听地址（并由健康检查复用同一解析逻辑），不使用 `0.0.0.0`；内置预构建的服务端程序与管理后台静态资源，运行时不做任何在线安装（`pull_policy: never`）；SQLite 数据库落在宿主机 `./data` 目录并挂载进容器，容器重建与宿主机重启后数据不丢。

部署步骤（目标机离线执行）：

1. 把整个离线包拷到目标机，进入目录后执行 `sha256sum -c SHA256SUMS.txt`，任何一行校验失败都应停止并重新拷贝，不要继续部署。
2. 核对并放置 TLS 证书：`server.crt`、`server.key`、`ca.pem` 已随包交付（与既有资产同源，不含根 CA 私钥 `ca.key`），部署前确认三份文件都在部署目录且私钥 `server.key`（及 `enterprise-server.env`）保持 `chmod 600`、公钥证书 `server.crt` 与 `ca.pem` 保持 `chmod 644`，不要重新签发；`server.crt`/`server.key` 挂载至容器 `/certs/` 供原生 TLS 监听使用，`ca.pem` 挂载至 `/certs/ca.pem` 供容器内上游校验，已信任内网根 CA 的客户端无需任何新增信任配置，见"TLS 证书"一节。
3. 首次启动时把引导管理员密码经环境变量传给脚本：`DSH_BOOTSTRAP_ADMIN_PASSWORD='<你的强密码>' ./load-and-deploy.sh`（生产多网卡宿主机若需仅绑定内网网卡，可同时传入 `DSH_PUBLISH_BIND_IP=10.128.4.9`），不要手工编辑包内 `enterprise-server.env` 填密码（手工改动会破坏 `SHA256SUMS.txt` 的后续校验）；引导管理员首次登录后台会被强制改密，改密后不再需要该变量，后续重启直接执行 `./load-and-deploy.sh`。脚本依次完成全包校验、镜像载入（`docker load -i images/*.tar`）、镜像存在性检查、启动容器（`docker compose up -d`）并等待服务端容器健康检查（healthz）通过；宿主机实际发布地址由 `DSH_PUBLISH_BIND_IP`（默认 `0.0.0.0`）与 `DSH_PUBLISH_PORT`（默认 `30098`）控制，客户端接入指引输出中的目标 IP/端口可用 `DSH_DEPLOY_TARGET_IP`（默认 `10.128.4.9`）与 `DSH_DEPLOY_TARGET_PORT`（默认 `30098`）覆盖。
4. （仅首次部署）注册客户端内置 key：`docker compose exec enterprise-server node /app/register-client-key.mjs`。该脚本把随客户端安装包一起发布的那把配对内置 key（与 `client-embed-metadata.json` 记录的同一把，尾号 `aTBA`，已内嵌在随包配对的 DEB/AppImage 客户端里）的 SHA-256 哈希注册进服务端 SQLite 的 `client_keys` 表，幂等可重复执行；它不生成新 key，也不需要重新打包客户端——客户端包内嵌的就是这把 key。注册后客户端即可登录并拉取模型，后续增减 key 在管理后台"内置 key 管理"页面操作。
5. 验收：确认防火墙放行 `10.128.4.9:30098`、`curl --cacert ca.pem https://10.128.4.9:30098/healthz` 返回 200、用客户端登录并完成一次流式对话逐段出字，即部署成功；无需任何 DNS 或 hosts 配置。

构建侧约定：离线包在构建机上导出完成后，构建机上不保留任何运行中的服务端相关容器（`docker ps` 查不到），避免构建机与目标机的流量混淆；导出的镜像 digest 与 `IMAGES_MANIFEST.json` 一致，全程可复验。

## 存量客户端迁移

曾按域名打包（内嵌 `https://harness.jz/...`）的客户端不重新打包，用系统策略把网关地址改回 IP 直连：

- 在终端 `/etc/dsh-kylin/policy.yml` 顶层写 `gatewayBase: https://10.128.4.9:30098/v1`，该值被提取为 `lockedGatewayBase`，模型列表与推理请求改发 IP 网关，且用户补丁改不回锁定值。
- 迁移策略文件由管理员统一下发，属于运维交付物，不入仓库。
- DEB 场景也可用 `/etc/dsh-kylin/deploy.yml` 只覆盖 `authBase`/`gatewayBase`（无锁定强制力，适合自愿迁移）。
- 迁移不要求用户重新登录：令牌与刷新令牌照常使用，服务端数据库无任何结构变更；根 CA 信任不变，`clientKey` 配对不变。
- 域名 `harness.jz` 的 DNS 记录与旧 dnsmasq / CoreDNS 模板（`dnsmasq-harness.jz.conf`、`Corefile.harness.jz`）在直连形态下不再需要，可在迁移完成后下线。

## 旧包（deepseek-harness，revision 6）升级至新包（jz-harness，revision 7+）说明

- 更名范围：自发行修订号（revision）7 起，客户端用户可见的文件与标识由 `deepseek-harness` 更名为 `jz-harness`：DEB 产物 `jz-harness_<版本>_<架构>.deb`（DEB 包名 `jz-harness`，安装目录 `/opt/jz-harness`）、AppImage 产物 `jz-harness-<版本>-<架构>.AppImage`、便携压缩包 `jz-harness-<版本>-<架构>.AppImage.tar.gz`、包内主可执行文件 `jz-harness.bin`；桌面入口、启动器、窗口标题与"关于"面板统一显示 `JZ Harness`（中文显示名 `机载Harness办公助手`），`StartupWMClass` 同步更新为 DEB `jz-harness` / AppImage `jz-harness-appimage`，与桌面入口一致以保证任务栏窗口与启动器配对。内部技术标识（`dsh` CLI、`DSH_*` 环境变量、`dsh://` 协议、`@deepseek-ai/*` npm 作用域、`appId: com.deepseek.harness.desktop`、`dsh-enterprise-server:0.1.1-offline` 服务端镜像标签、`enterprise.json`/`systemPolicy` 字段等）全部保持不变，客户端与服务端的对接方式不变。
- DEB 升级（避免重复菜单项）：DEB 包名由 `deepseek-harness` 改为 `jz-harness`、安装目录由 `/opt/DeepSeek Harness` 改为 `/opt/jz-harness`，`apt`/`dpkg` 因此把两者视为互不相关的不同包——安装新包不会自动替换或卸载旧包，两包并存时开始菜单会出现两个客户端入口。推荐顺序：先执行 `sudo apt remove deepseek-harness` 卸载旧包，再安装新包（`sudo apt install ./jz-harness_<版本>_<架构>.deb`，或经内网软件中心分发）；先装新包、后卸旧包同样可行，两者短暂共存期间 `/opt/DeepSeek Harness` 与 `/opt/jz-harness` 互不干扰，卸载旧包后其目录随之移除，个别残留文件可手动清理，不影响新包运行。
- AppImage 升级：直接用新的 `jz-harness-<版本>-<架构>.AppImage` 替换旧 `.AppImage` 文件即可（可沿用原存放目录）；曾执行过"添加到应用菜单"的用户，对新文件再执行一次"添加到应用菜单"——新入口写入 `jz-harness-appimage.desktop` 并指向新文件，同时自动清理带 `X-DeepSeek-Harness-AppImage=true` 标记的旧入口 `deepseek-harness-appimage.desktop`，开始菜单不会残留第二个客户端入口。使用便携压缩包的用户解压新的 `jz-harness-<版本>-<架构>.AppImage.tar.gz`，用新文件夹整体替换旧文件夹即可。
- 用户数据兼容（均不变）：核心 `dsh` 用户数据（profile、会话记录、企业登录凭证）存放在 `~/.dsh`（可用 `DSH_HOME` 环境变量覆盖），与包名和产品名无关；Electron 的应用名取自包内 `apps/desktop/package.json` 的 `name`（`@deepseek-ai/dsh-desktop`，未更名），因此 `userData` 目录（Linux 下 `~/.config/@deepseek-ai/dsh-desktop`，窗口状态、界面偏好缓存等）位置同样不变。升级后登录状态、全部会话与窗口布局等本地偏好完整保留、无需重新登录，无任何数据重置。
- 随更名迁移的两个用户目录：语音模型缓存由 `~/.local/share/deepseek-harness/voice/<deb|appimage>` 迁移到 `~/.local/share/jz-harness/voice/<deb|appimage>`——此前离线预置过语音模型的终端应把旧目录内容复制/移动到新路径，或在新包内重新预置一次；便携兼容模式（默认目录不可写时自动启用）的数据回退目录由 `.deepseek-harness-data` 更名为 `.jz-harness-data`，沿用旧便携目录的用户把数据移入新目录即可，显式指定数据位置或 DEB/AppImage 常规安装的用户不受影响。
- 与网关 IP 直连的关系：包更名与上一节"存量客户端迁移"互不冲突；旧包无论是否曾迁移到 `harness.jz` 域名网关，都按本节方式升级到新包，新包内嵌地址为 `https://10.128.4.9:30098/v1` 与 `https://10.128.4.9:30098/auth`。

## 直连故障排查

客户端连不上 `https://10.128.4.9:30098` 时表现为"无法连接模型服务"类提示并按既有退避间隔重试；已登录用户沿用上一次成功拉到的模型列表（缓存回退），不显示写死的兜底模型。排查顺序：

1. 终端上执行 `curl --cacert ca.pem https://10.128.4.9:30098/healthz`，确认返回 200 `{"ok":true}`；连接被拒优先检查服务端容器是否健康（`docker compose ps`、`docker compose logs enterprise-server`）、宿主机防火墙与端口发布是否放行 `30098`。
2. 证书报错时核对 `server.crt` 的 SAN 是否包含 `IP:10.128.4.9`、有效期是否过期，以及终端是否信任包内 `ca.pem`（`openssl x509 -in server.crt -noout -text | grep -A1 "Subject Alternative Name"`）。
3. 流式对话出现整段延迟或卡顿时，确认链路上没有引入任何缓冲的中间层（本形态没有反向代理；若企业侧另加代理须关闭响应缓冲），并检查服务端 `DSH_ENTERPRISE_UPSTREAM_TIMEOUT_MS` 是否足够长。
