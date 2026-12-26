#!/usr/bin/env node
/**
 * 将客户端 DEB / AppImage 安装包内置的 clientKey 幂等注册到企业服务端 SQLite 数据库。
 *
 * 用法（参数可通过 CLI 选项或环境变量传入）：
 *   DSH_CLIENT_KEY_ID=ck_... \
 *   DSH_CLIENT_KEY_HASH=<64位小写hex SHA-256> \
 *   DSH_CLIENT_KEY_LAST4=<末4位> \
 *   DSH_CLIENT_KEY_NAME="麒麟桌面客户端内置接入密钥" \
 *   node register-client-key.mjs [dbPath]
 *
 * 或显式传参：
 *   node register-client-key.mjs --db <dbPath> --key-id <id> --key-hash <sha256> --last4 <last4> [--name <name>]
 */
import { DatabaseSync } from 'node:sqlite'

function parseArgs(argv) {
  const out = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--db' || arg === '--key-id' || arg === '--key-hash' || arg === '--last4' || arg === '--name') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`选项 ${arg} 缺少参数值`)
      out[arg] = value
      i += 1
    } else if (arg.startsWith('--')) {
      throw new Error(`未知选项：${arg}`)
    } else {
      positional.push(arg)
    }
  }
  return { opts: out, positional }
}

const { opts, positional } = parseArgs(process.argv.slice(2))
const dbPath = opts['--db']
  ?? positional[0]
  ?? process.env.DSH_ENTERPRISE_DB_PATH
  ?? '/var/lib/dsh-enterprise-server/enterprise.sqlite'
const keyId = (opts['--key-id'] ?? process.env.DSH_CLIENT_KEY_ID ?? '').trim()
const keyHash = (opts['--key-hash'] ?? process.env.DSH_CLIENT_KEY_HASH ?? '').trim().toLowerCase()
const last4 = (opts['--last4'] ?? process.env.DSH_CLIENT_KEY_LAST4 ?? '').trim()
const keyName = (opts['--name'] ?? process.env.DSH_CLIENT_KEY_NAME ?? '客户端内置接入密钥').trim()

const missing = []
if (keyId === '') missing.push('DSH_CLIENT_KEY_ID / --key-id')
if (keyHash === '') missing.push('DSH_CLIENT_KEY_HASH / --key-hash')
if (last4 === '') missing.push('DSH_CLIENT_KEY_LAST4 / --last4')
if (missing.length > 0) {
  console.error(`错误：缺少必要参数：${missing.join(', ')}`)
  process.exit(1)
}
if (!/^[0-9a-f]{64}$/u.test(keyHash)) {
  console.error('错误：DSH_CLIENT_KEY_HASH / --key-hash 必须为 64 位十六进制 SHA-256 摘要')
  process.exit(1)
}
if (last4.length !== 4) {
  console.error('错误：DSH_CLIENT_KEY_LAST4 / --last4 必须为 4 位字符')
  process.exit(1)
}

const db = new DatabaseSync(dbPath, { timeout: 5000 })
try {
  const now = Date.now()
  db.prepare(`
    INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
    VALUES (?, ?, ?, ?, 'active', ?)
    ON CONFLICT(key_hash) DO UPDATE SET status = 'active'
  `).run(keyId, keyName, keyHash, last4, now)
  console.log(`已成功注册/激活客户端内置密钥 (尾号: ${last4}, SHA256前8位: ${keyHash.slice(0, 8)}) -> ${dbPath}`)
} finally {
  db.close()
}
