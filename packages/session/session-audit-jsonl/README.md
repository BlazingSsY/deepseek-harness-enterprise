---
description: "Local JSONL security audit log plugin recording identity, model, shell, file write, approval, plugin, and policy events."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-audit-jsonl

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-session-audit-jsonl` observes runtime events across identity, model calls, shell tools, file writes, approvals, plugin operations, and policy updates, persisting one JSONL record per event to `~/.dsh/audit/audit.jsonl`.

Writes serialize per file path, restrict to owner-only POSIX permissions, and stay isolated from conversation execution on I/O errors. Shell commands redact credentials before persistence, and `includeConversationBody` stays `false` by default.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-session-audit-jsonl` in profiles (`web-app`, `headless`) where local audit logging is required. Each line written to disk is a UTF-8 JSON object containing `ts` (UTC ISO 8601), `username` (authenticated enterprise username or `null`), `kind`, and allowlisted `detail`.

### Configuration

```yaml
- id: session-audit-jsonl
  name: '@deepseek-ai/dsh-session-audit-jsonl'
  config:
    includeConversationBody: false
    filePath: ~/.dsh/audit/audit.jsonl
```

| Field | Default | Meaning |
|---|---|---|
| `includeConversationBody` | `false` | Strict boolean; when `true`, includes user-authored `prompt` (`source.kind === 'user'`) and `response` on `model_call` entries. Changing this value hot-reloads the plugin |
| `filePath` | `dshHomePath('audit', 'audit.jsonl')` | Target JSONL file path; parent directories are created at `0700` and the audit file at `0600` on POSIX |

### Audited event kinds

| `kind` | Sources | Recorded fields |
|---|---|---|
| `auth` | `enterprise-identity/signed-in`, `enterprise-identity/signed-out`, `authorization/settled` | Sign-in/sign-out username and reason, or allowlisted `{ action, provider, credentialRef, outcome }` |
| `model_call` | `session/event` (`request/header`, `user/message`, `assistant/message`, `turn/end`) | `sessionId`, `turn`, `step`, `provider`, `model`, `usage`, `interrupted`, error code on failed turns, plus optional bodies |
| `shell_command` | `tools/result` (`bash`, `pwsh`) | `sessionId`, `callId`, `toolName`, credential-redacted `command`, `isError` |
| `file_write` | `tools/result` (`write`, `edit`, `apply_patch`, mutating `str_replace_editor`) | `sessionId`, `callId`, `operation`, `path`, `isError` without file content |
| `approval` | `session/event` (`approval/asked`, `approval/decided`) | `sessionId`, `approvalId`, `toolName`, `callId`, `outcome` |
| `plugin_change` | `plugin-manager/operation` (`phase === 'settled'`) | `reason`, `target`, `enabled`, `version`, `changed`, `errorCode` |
| `policy_change` | `permission/preset`, `settings/document-updated`, `app-boot/config-reload` | `source`, `preset` or `ns`, `revision`, `sessionId` |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section maps the package layout; behavioral contracts are documented in [Use this package](#use-this-package).

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Schemastery `Config`, `SessionAuditJsonlService`, event listeners, route seeding, and shutdown drain |
| [`src/extractors.ts`](src/extractors.ts) | Pure allowlist extractors for tool results, file mutations, patch paths, and credential references |
| [`src/redact.ts`](src/redact.ts) | `redactCommandCredentials` helper masking Bearer tokens, CLI flags, env vars, `user:pass@` URLs, keys, and JWTs |
| [`src/writer.ts`](src/writer.ts) | Process-wide per-path FIFO write queue, POSIX `0700`/`0600` enforcement, and `audit.write.failed`/`recovered` logging |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session subsystem](../../../docs/subsystems/session.md) — core `Session` log events and projection model.

-----

<a id="model-experience"></a>
## Model Experience

### Audit event subscription

#### What the model sees

Nothing. This plugin observes `session/event`, `tools/result`, identity, plugin, and settings events out of band and contributes no tools, system-prompt sections, or messages.

#### Token effect

Zero prompt or completion tokens. Enabling `includeConversationBody` writes `user/message` and `assistant/message` text to local JSONL storage without altering model payloads.

#### KV Cache effect

Zero KV cache impact because request headers, tool declarations, and message histories remain untouched.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Local unrotated append-only file** — Records append continuously to the configured `audit.jsonl` path; log rotation, archival, and external SIEM shipping are out of scope for this package.
- **Process-local failure counters** — `droppedCount` and outage recovery logs track writes dropped during the active plugin lifetime rather than persisting across restarts.
- **Best-effort Windows permissions** — Owner-only `0700`/`0600` mode tightening applies to POSIX filesystems; Windows permission inheritance follows host OS ACL defaults.

<a id="dev-note"></a>
### Dev Note

Extractors live in `src/extractors.ts` and the fail-isolated writer in `src/writer.ts`; reload behavior is owned by the Loader.
