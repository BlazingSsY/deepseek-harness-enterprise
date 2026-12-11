# 企业网关域名化部署指南（harness.jz）

内网企业部署的服务端网关由固定 IP+端口访问（如 `https://10.128.4.9:18088/v1`）迁移为自建域名访问：客户端只内嵌 `https://harness.jz/v1` 与 `https://harness.jz/auth`，内网 DNS 把 `harness.jz` 解析到网关服务器 `10.128.4.9`。本文面向内网运维与管理员，覆盖 DNS、TLS、443 反向代理、存量客户端迁移与故障排查；需求背景见[一期 PRD](PRD-dsh-kylin-enterprise.md)与[二期 PRD](PRD-dsh-kylin-enterprise-phase2.md)。

## 客户端与网关地址

- 客户端打包内嵌值：`authBase` 为 `https://harness.jz/auth`，`gatewayBase` 为 `https://harness.jz/v1`；标准 HTTPS 443 端口，地址中不出现显式端口，打包产物 `enterprise.json` 中不含任何 IP 字面量。
- 地址仍须满足内嵌校验规则：HTTPS、无用户信息、无查询参数、无片段；打包输入方式见[发布说明](../kylin-releases.zh.md)。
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

## 存量客户端迁移

旧 IP+端口打包的客户端不重新打包，用系统策略把网关地址锁定到域名：

- 在终端 `/etc/dsh-kylin/policy.yml` 顶层写 `gatewayBase: https://harness.jz/v1`，该值被提取为 `lockedGatewayBase`，模型列表与推理请求改发域名网关，且用户补丁改不回锁定值。
- 迁移策略文件由管理员统一下发，属于运维交付物，不入仓库。
- DEB 场景也可用 `/etc/dsh-kylin/deploy.yml` 只覆盖 `authBase`/`gatewayBase`（无锁定强制力，适合自愿迁移）。
- 迁移不要求用户重新登录：令牌与刷新令牌照常使用，服务端数据库无任何结构变更。

## DNS 故障排查

`harness.jz` 名称解析失败时，客户端表现为"无法连接模型服务"类提示并按既有退避间隔重试；已登录用户沿用上一次成功拉到的模型列表（缓存回退），不显示写死的兜底模型。排查顺序：

1. 终端上执行 `nslookup harness.jz`（或 `getent hosts harness.jz`），确认返回 `10.128.4.9`；解析失败优先检查终端是否使用内网 DNS、A 记录是否存在、试点 hosts 是否被改动。
2. 解析正常但连不上时，检查 443 监听、证书链与 `https://harness.jz/healthz` 探活返回。
3. 流式对话出现整段延迟或卡顿时，检查反向代理是否关闭了缓冲（`proxy_buffering off`、`X-Accel-Buffering: no`）以及读超时是否足够长。
