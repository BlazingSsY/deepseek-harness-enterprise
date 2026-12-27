# 企业网关域名化部署指南（harness.jz）

内网企业部署的服务端网关由固定 IP+端口访问（如 `https://10.128.4.9:18088/v1`）迁移为自建域名访问：客户端只内嵌 `https://harness.jz/v1` 与 `https://harness.jz/auth`，内网 DNS 把 `harness.jz` 解析到网关服务器 `10.128.4.9`。本文面向内网运维与管理员，覆盖 DNS、TLS、443 反向代理、存量客户端迁移与故障排查；需求背景见[一期 PRD](PRD-dsh-kylin-enterprise.md)与[二期 PRD](PRD-dsh-kylin-enterprise-phase2.md)。

## 客户端与网关地址

- 客户端打包内嵌值：`authBase` 为 `https://harness.jz/auth`，`gatewayBase` 为 `https://harness.jz/v1`；标准 HTTPS 443 端口，地址中不出现显式端口，打包产物 `enterprise.json` 中不含任何 IP 字面量。
- 地址仍须满足内嵌校验规则：HTTPS、无用户信息、无查询参数、无片段；打包输入方式见发布说明（`docs/kylin-releases.zh.md`）。
- 服务端路由本身与域名无关（不校验 Host 头），域名只由 DNS 与 TLS 证书承载；`/auth`、`/v1`、`/admin`、`/healthz` 路由不变。

## 内网 DNS 配置

在内网 DNS 上为 `harness.jz` 添加 A 记录指向 `10.128.4.9`，AD DNS、dnsmasq、CoreDNS 均可承载；试点期允许终端先用 hosts 文件过渡。

dnsmasq 示例（加入 `dnsmasq.conf` 或 `/etc/dnsmasq.d/harness.jz.conf`）：

```conf
address=/harness.jz/10.128.4.9
```

CoreDNS 示例（`Corefile`）：

```corefile
harness.jz:53 {
    errors
    hosts {
        10.128.4.9 harness.jz
        fallthrough
    }
}
```

试点期 hosts 片段（逐台终端，正式迁移前应改走 DNS）：

```text
10.128.4.9 harness.jz
```

## TLS 证书

- 服务端证书由既有内网根 CA 签发：`CN=harness.jz`，`subjectAltName` 至少含 `DNS:harness.jz`；过渡期建议同时含 `IP:10.128.4.9`，让直连 IP 的旧客户端照常通过校验。
- 建议有效期 3650 天（或 1095 天），`keyUsage` 为 `digitalSignature, keyEncipherment`，`extendedKeyUsage` 为 `serverAuth`。
- 已信任该根 CA 的存量客户端无需重新分发任何信任材料；用根 CA 私钥签新证书即可平滑替换。
- 证书与私钥部署到服务器后设置 `chmod 600`；私钥与根 CA 私钥不入仓库、不打进客户端包。

## 443 接入形态与 SSE 无缓冲转发

两种形态任选其一，均需保证流式推理（SSE）不被缓冲：

- **443 直绑**：`dsh-enterprise-server` 直接监听内网网卡 IP `10.128.4.9:443` 并加载新证书（`DSH_ENTERPRISE_TLS_CERT`/`DSH_ENTERPRISE_TLS_KEY`）；`WebServer.Config` 拒绝 `0.0.0.0`/`::` 通配地址，`DSH_ENTERPRISE_HOST` 必须填本机显式 IP。
- **反向代理**：nginx（或 caddy）监听 443 终结 TLS，以明文 `http://127.0.0.1:18088` 转发到本机 `dsh-enterprise-server`；服务端保持 `DSH_ENTERPRISE_HOST=127.0.0.1`、不启用 TLS（启用会与反代的明文上游不匹配导致 502），18088 只绑回环地址不对外暴露。

nginx 关键配置（完整模板见部署包 `nginx-harness.jz.conf`）：

```nginx
server {
    listen 443 ssl;
    server_name harness.jz;

    ssl_certificate     /etc/dsh-enterprise-server/server.crt;
    ssl_certificate_key /etc/dsh-enterprise-server/server.key;

    location / {
        proxy_pass http://127.0.0.1:18088;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_buffering off;
        proxy_cache off;
        gzip off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
        add_header X-Accel-Buffering "no" always;
    }
}
```

caddy 等价要点：`reverse_proxy` 默认不缓冲流式响应，保留长超时（如 `flush_interval -1` 的语义由默认透传满足），并确认未启用任何响应缓冲中间件。

## 纯内网离线 Docker 镜像包部署（推荐，零外网依赖）

面向完全无外网的部署机器：把 nginx 反向代理与 `enterprise-server` 全部容器化，打成一份离线镜像包整体交付；目标机只需安装 Docker，无需 `docker pull`、`npm install` 或任何公网访问。该形态对应上一节的"反向代理"形态，只是把 nginx 与服务端装进容器并离线交付，SSE 无缓冲要求同样由 nginx 配置保证；与宿主机直装时 nginx 到本机服务端走明文回环不同，容器形态下 nginx 到服务端容器之间也是校验过的 HTTPS，全程端到端 TLS。

离线包内容（目录结构示例）：

```text
offline-bundle/
├── images/
│   ├── nginx-stable-alpine.tar      # nginx:stable-alpine，linux/amd64，固定镜像 digest
│   └── enterprise-server.tar        # node:24-slim + 预构建 enterprise-server 与管理后台 static/
├── IMAGES_MANIFEST.json            # 镜像名、tag、digest 清单
├── SHA256SUMS.txt                  # 全包校验和
├── docker-compose.yml              # nginx 443 TLS + enterprise-server + SQLite 持久化
├── nginx-harness.jz.conf           # 443 TLS 与 SSE 无缓冲转发配置
├── enterprise-server.env           # 容器环境变量（引导密码经环境变量注入，不改此文件）
├── server.crt / server.key / ca.pem  # 既有 harness.jz 证书与内网根 CA（随包交付）
├── register-client-key.mjs         # 客户端内置 key 配对注册脚本
├── dnsmasq-harness.jz.conf / Corefile.harness.jz  # DNS 模板
└── load-and-deploy.sh              # 一键离线部署脚本
```

`docker-compose.yml` 要点：两个容器跑在私有 compose 网络 `dsh-intranet` 上，服务端的监听地址不对宿主机发布，唯一入口是 nginx 发布的 443。nginx 容器监听 443 用既有 `harness.jz` 证书终结客户端 TLS，之后以 `https://enterprise-server:18088` 转发到服务端容器并校验这一跳（`proxy_ssl_verify on` + 挂载的 `ca.pem`、`proxy_ssl_name harness.jz`）；服务端容器基于 `node:24-slim`，用挂载的 `server.crt`/`server.key` 在容器内启用原生 TLS 监听（服务端对非回环监听地址强制 TLS，明文 HTTP 只允许回环地址），入口脚本自动把本容器的非通配 IPv4 写入监听地址，不使用 `0.0.0.0`；内置预构建的服务端程序与管理后台静态资源，运行时不做任何在线安装。SSE 无缓冲配置同上一节（`proxy_buffering off`、`gzip off`、`add_header X-Accel-Buffering "no" always`、`proxy_read_timeout`/`proxy_send_timeout` 均为 600 秒）；SQLite 数据库落在宿主机 `./data` 目录并挂载进容器，容器重建与宿主机重启后数据不丢。

部署步骤（目标机离线执行）：

1. 把整个离线包拷到目标机，进入目录后执行 `sha256sum -c SHA256SUMS.txt`，任何一行校验失败都应停止并重新拷贝，不要继续部署。
2. 核对并放置 TLS 证书：`server.crt`、`server.key`、`ca.pem` 已随包交付（与既有 `harness.jz` 资产同源），部署前确认三份文件都在部署目录并保持 `chmod 600`，不要重新签发；`server.crt`/`server.key` 同时供 nginx 的 443 监听与服务端容器内的原生 TLS 监听使用，`ca.pem` 供 nginx 校验到服务端容器的 HTTPS 上游，三份文件都会被 compose 挂载进容器；已信任内网根 CA 的客户端无需任何新增信任配置，见"TLS 证书"一节。
3. 首次启动时把引导管理员密码经环境变量传给脚本：`DSH_BOOTSTRAP_ADMIN_PASSWORD='<你的强密码>' ./load-and-deploy.sh`，不要手工编辑包内 `enterprise-server.env` 填密码（手工改动会破坏 `SHA256SUMS.txt` 的后续校验）；引导管理员首次登录后台会被强制改密，改密后不再需要该变量，后续重启直接执行 `./load-and-deploy.sh`。脚本依次完成全包校验、镜像载入（`docker load -i images/*.tar`）、镜像存在性检查、启动容器（`docker compose up -d`）并等待服务端容器健康检查（healthz）通过；手工部署时也可按这三个命令逐步执行。
4. （仅首次部署）注册客户端内置 key：`docker compose exec enterprise-server node /app/register-client-key.mjs --key-id <CLIENT_KEY_ID> --key-hash <CLIENT_KEY_SHA256> --last4 <CLIENT_KEY_LAST4>`（参数值取自 `client-embed-metadata.json`，也支持环境变量 `DSH_CLIENT_KEY_ID` / `DSH_CLIENT_KEY_HASH` / `DSH_CLIENT_KEY_LAST4`）。该脚本把随客户端安装包一起发布的那把配对内置 key（与 `client-embed-metadata.json` 记录的同一把，尾号 `XXXX`，已内嵌在随包配对的 DEB/AppImage 客户端里）的 SHA-256 哈希注册进服务端 SQLite 的 `client_keys` 表，幂等可重复执行；它不生成新 key，也不需要重新打包客户端——客户端包内嵌的就是这把 key。注册后客户端即可登录并拉取模型，后续增减 key 在管理后台"内置 key 管理"页面操作。
5. 复用既有 DNS 资产：按"内网 DNS 配置"一节把 `harness.jz` 的 A 记录指向目标机 IP（dnsmasq / CoreDNS / AD DNS 均可，包内附 dnsmasq 与 CoreDNS 模板）；试点期终端可先用 hosts 文件过渡。
6. 验收：终端解析 `harness.jz` 返回目标机 IP、`curl --cacert ca.pem https://harness.jz/healthz` 返回 200、用客户端登录并完成一次流式对话逐段出字，即部署成功。

构建侧约定：离线包在构建机上导出完成后，构建机上不保留任何运行中的服务端相关容器（`docker ps` 查不到），避免构建机与目标机的流量混淆；导出的镜像 digest 与 `IMAGES_MANIFEST.json` 一致，全程可复验。

## 存量客户端迁移

旧 IP+端口打包的客户端不重新打包，用系统策略把网关地址锁定到域名：

- 在终端 `/etc/dsh-kylin/policy.yml` 顶层写 `gatewayBase: https://harness.jz/v1`，该值被提取为 `lockedGatewayBase`，模型列表与推理请求改发域名网关，且用户补丁改不回锁定值。
- 迁移策略文件由管理员统一下发，属于运维交付物，不入仓库。
- DEB 场景也可用 `/etc/dsh-kylin/deploy.yml` 只覆盖 `authBase`/`gatewayBase`（无锁定强制力，适合自愿迁移）。
- 迁移不要求用户重新登录：令牌与刷新令牌照常使用，服务端数据库无任何结构变更。

## 旧包（deepseek-harness，revision 6）升级至新包（jz-harness，revision 7+）说明

- 更名范围：自发行修订号（revision）7 起，客户端用户可见的文件与标识由 `deepseek-harness` 更名为 `jz-harness`：DEB 产物 `jz-harness_<版本>_<架构>.deb`（DEB 包名 `jz-harness`，安装目录 `/opt/jz-harness`）、AppImage 产物 `jz-harness-<版本>-<架构>.AppImage`、便携压缩包 `jz-harness-<版本>-<架构>.AppImage.tar.gz`、包内主可执行文件 `jz-harness.bin`；桌面入口、启动器、窗口标题与"关于"面板统一显示 `JZ Harness`（中文显示名 `机载Harness办公助手`），`StartupWMClass` 同步更新为 DEB `jz-harness` / AppImage `jz-harness-appimage`，与桌面入口一致以保证任务栏窗口与启动器配对。内部技术标识（`dsh` CLI、`DSH_*` 环境变量、`dsh://` 协议、`@deepseek-ai/*` npm 作用域、`appId: com.deepseek.harness.desktop`、`dsh-enterprise-server:0.2.1-offline` 服务端镜像标签、`enterprise.json`/`systemPolicy` 字段等）全部保持不变，客户端与服务端的对接方式不变。
- DEB 升级（避免重复菜单项）：DEB 包名由 `deepseek-harness` 改为 `jz-harness`、安装目录由 `/opt/DeepSeek Harness` 改为 `/opt/jz-harness`，`apt`/`dpkg` 因此把两者视为互不相关的不同包——安装新包不会自动替换或卸载旧包，两包并存时开始菜单会出现两个客户端入口。推荐顺序：先执行 `sudo apt remove deepseek-harness` 卸载旧包，再安装新包（`sudo apt install ./jz-harness_<版本>_<架构>.deb`，或经内网软件中心分发）；先装新包、后卸旧包同样可行，两者短暂共存期间 `/opt/DeepSeek Harness` 与 `/opt/jz-harness` 互不干扰，卸载旧包后其目录随之移除，个别残留文件可手动清理，不影响新包运行。
- AppImage 升级：直接用新的 `jz-harness-<版本>-<架构>.AppImage` 替换旧 `.AppImage` 文件即可（可沿用原存放目录）；曾执行过"添加到应用菜单"的用户，对新文件再执行一次"添加到应用菜单"——新入口写入 `jz-harness-appimage.desktop` 并指向新文件，同时自动清理带 `X-DeepSeek-Harness-AppImage=true` 标记的旧入口 `deepseek-harness-appimage.desktop`，开始菜单不会残留第二个客户端入口。使用便携压缩包的用户解压新的 `jz-harness-<版本>-<架构>.AppImage.tar.gz`，用新文件夹整体替换旧文件夹即可。
- 用户数据兼容（均不变）：核心 `dsh` 用户数据（profile、会话记录、企业登录凭证）存放在 `~/.dsh`（可用 `DSH_HOME` 环境变量覆盖），与包名和产品名无关；Electron 的应用名取自包内 `apps/desktop/package.json` 的 `name`（`@deepseek-ai/dsh-desktop`，未更名），因此 `userData` 目录（Linux 下 `~/.config/@deepseek-ai/dsh-desktop`，窗口状态、界面偏好缓存等）位置同样不变。升级后登录状态、全部会话与窗口布局等本地偏好完整保留、无需重新登录，无任何数据重置。
- 随更名迁移的两个用户目录：语音模型缓存由 `~/.local/share/deepseek-harness/voice/<deb|appimage>` 迁移到 `~/.local/share/jz-harness/voice/<deb|appimage>`——此前离线预置过语音模型的终端应把旧目录内容复制/移动到新路径，或在新包内重新预置一次；便携兼容模式（默认目录不可写时自动启用）的数据回退目录由 `.deepseek-harness-data` 更名为 `.jz-harness-data`，沿用旧便携目录的用户把数据移入新目录即可，显式指定数据位置或 DEB/AppImage 常规安装的用户不受影响。
- 与网关域名化的关系：包更名与上一节"存量客户端迁移"互不冲突；旧包无论是否已迁移到 `harness.jz` 域名网关，都按本节方式升级到新包，新包内嵌地址仍为 `https://harness.jz/v1` 与 `https://harness.jz/auth`。

## DNS 故障排查

`harness.jz` 名称解析失败时，客户端表现为"无法连接模型服务"类提示并按既有退避间隔重试；已登录用户沿用上一次成功拉到的模型列表（缓存回退），不显示写死的兜底模型。排查顺序：

1. 终端上执行 `nslookup harness.jz`（或 `getent hosts harness.jz`），确认返回 `10.128.4.9`；解析失败优先检查终端是否使用内网 DNS、A 记录是否存在、试点 hosts 是否被改动。
2. 解析正常但连不上时，检查 443 监听、证书链与 `https://harness.jz/healthz` 探活返回。
3. 流式对话出现整段延迟或卡顿时，检查反向代理是否关闭了缓冲（`proxy_buffering off`、`X-Accel-Buffering: no`）以及读超时是否足够长。
