/** Localized labels and repair advice for deployment diagnostics. */

/** English diagnostic-page copy. */
export const en = {
  title: 'Intranet diagnostics',
  intro: 'Read runtime information or explicitly check the configured intranet model directory. Opening this page sends no network request.',
  scope: 'Checks cover OS, architecture, Node.js, glibc, launch proxy and CA configuration, and model-directory access. FUSE, sandbox support and model inference require separate checks on the target machine.',
  local: 'Read local information', probe: 'Check intranet models', busy: 'Collecting…', cancel: 'Cancel',
  error: 'The report could not be collected. Check the Host connection and try again.',
  privacy: 'The report contains configuration presence only. It excludes endpoint addresses, credentials, proxy values, certificate paths, host names and model names. Preview it before exporting.',
  environment: 'Runtime', network: 'Launch configuration', gateway: 'Model directory',
  platform: 'Operating system', architecture: 'Architecture', osRelease: 'OS release', nodeVersion: 'Node.js', glibcVersion: 'glibc',
  httpProxyConfigured: 'HTTP proxy', httpsProxyConfigured: 'HTTPS proxy', allProxyConfigured: 'General proxy', noProxyConfigured: 'Proxy bypass list', extraCaConfigured: 'Additional CA certificates',
  configured: 'Configured', absent: 'Not configured', unavailable: 'Not reported',
  configurationHint: 'Presence does not confirm that a proxy is active or that certificates are valid. CA changes require restarting the Host.',
  modelCount: 'Advertised models', httpStatus: 'HTTP status', generatedAt: 'Collected at',
  preview: 'Preview report JSON', export: 'Export JSON', truncated: 'Report preview truncated.',
  'diagnosis.not-tested': 'Gateway not tested. Use “Check intranet models” to request its model directory.',
  'diagnosis.available': 'The model directory is reachable. This does not test inference, tool calling or image support.',
  'diagnosis.not-configured': 'No matching intranet route or discovery operation is loaded. Check the intranet plugin entry id and provider id.',
  'diagnosis.authentication': 'Authentication failed. Check the gateway credential and its access permissions.',
  'diagnosis.timeout': 'The gateway did not finish before the discovery deadline. Check network routing and gateway load, then review discoveryTimeoutMs.',
  'diagnosis.dns': 'The gateway name could not be resolved. Check intranet DNS and the configured host name.',
  'diagnosis.connection': 'The gateway connection failed. Check the service port, firewall, proxy and NO_PROXY configuration.',
  'diagnosis.certificate': 'TLS certificate verification failed. Check the certificate chain, expiry and host name; configure the enterprise CA and restart the Host.',
  'diagnosis.empty-catalog': 'The gateway returned no models. Check that models are deployed and visible to this credential.',
  'diagnosis.cancelled': 'The check was cancelled. Run it again when ready.',
  'diagnosis.unavailable': 'The model directory request failed. Check the gateway service and the configured API path.',
}

/** Keys owned by the intranet settings page. */
export type IntranetSettingsKey = keyof typeof en

/** Simplified Chinese diagnostic-page copy. */
export const zh: Record<IntranetSettingsKey, string> = {
  title: '内网诊断',
  intro: '读取运行环境信息，或手动检测已配置的内网模型目录。打开此页面不会发起网络请求。',
  scope: '检查范围包括系统、架构、Node.js、glibc、启动代理与 CA 配置及模型目录访问。FUSE、沙箱支持和模型推理须在目标机器上另行验证。',
  local: '读取本机信息', probe: '检测内网模型', busy: '正在收集…', cancel: '取消',
  error: '无法收集报告。请检查与 Host 的连接后重试。',
  privacy: '报告只显示配置是否存在，不包含接口地址、密钥、代理值、证书路径、主机名和模型名称。请预览后再导出。',
  environment: '运行环境', network: '启动配置', gateway: '模型目录',
  platform: '操作系统', architecture: '架构', osRelease: '系统版本', nodeVersion: 'Node.js', glibcVersion: 'glibc',
  httpProxyConfigured: 'HTTP 代理', httpsProxyConfigured: 'HTTPS 代理', allProxyConfigured: '通用代理', noProxyConfigured: '代理绕过列表', extraCaConfigured: '附加 CA 证书',
  configured: '已配置', absent: '未配置', unavailable: '未报告',
  configurationHint: '存在配置不代表代理已生效或证书有效。修改 CA 配置后须重启 Host。',
  modelCount: '目录模型数', httpStatus: 'HTTP 状态码', generatedAt: '收集时间',
  preview: '预览报告 JSON', export: '导出 JSON', truncated: '报告预览已截断。',
  'diagnosis.not-tested': '尚未检测网关。点击“检测内网模型”后才会请求模型目录。',
  'diagnosis.available': '模型目录可访问。此检查不验证推理、工具调用或图像支持。',
  'diagnosis.not-configured': '未加载匹配的内网模型路由或发现操作。请检查内网插件的入口 id 和 providerId。',
  'diagnosis.authentication': '身份验证失败。请检查网关密钥及其访问权限。',
  'diagnosis.timeout': '网关未在发现时限内响应。请检查网络路由和网关负载，再检查 discoveryTimeoutMs 设置。',
  'diagnosis.dns': '无法解析网关名称。请检查内网 DNS 和配置的主机名。',
  'diagnosis.connection': '网关连接失败。请检查服务端口、防火墙、代理及 NO_PROXY 配置。',
  'diagnosis.certificate': 'TLS 证书校验失败。请检查证书链、有效期和主机名；配置企业 CA 后重启 Host。',
  'diagnosis.empty-catalog': '网关未返回任何模型。请检查模型是否已部署，以及当前密钥是否有权查看。',
  'diagnosis.cancelled': '检查已取消。准备好后可重新检测。',
  'diagnosis.unavailable': '请求模型目录失败。请检查网关服务及配置的 API 路径。',
}
