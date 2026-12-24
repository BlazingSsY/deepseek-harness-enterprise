#!/usr/bin/env node
/** 将客户端 DEB / AppImage 安装包内置的 clientKey（与 10.128.4.9 部署包同一把，尾号 aTBA）幂等注册到 harness.jz 服务端 SQLite 数据库。 */
import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2] ?? process.env.DSH_ENTERPRISE_DB_PATH ?? "/var/lib/dsh-enterprise-server/enterprise.sqlite"
const keyId = "ck_969aa027a5b4be3de51aa716bf0f9fd7"
const keyName = "麒麟桌面客户端内置接入密钥 (v0.1.2, harness.jz)"
const keyHash = "9e9a2ad1a54ef1d4e129fc262d63e5ce6f505eb5e41a93d7bfc55595d8eecc2a"
const last4 = "aTBA"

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
