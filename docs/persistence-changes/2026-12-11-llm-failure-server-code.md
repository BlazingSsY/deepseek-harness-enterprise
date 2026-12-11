---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-llm-failure-server-code

English | [中文](2026-12-11-llm-failure-server-code.zh.md)

## Summary

Adds the optional serverCode string to LlmFailure, the normalized provider or transport failure payload embedded in assistant/attempt and assistant/message stream failure chunks, llm/retry events, and turn/end reason errors. The decision is same-version: the property is optional and absent whenever an adapter recognizes no structured provider error code.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-llm-failure-server-code
baseline: false
changes:
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "95e9e36a6fb80ecd1bc916fb425a27bdfb689b46fabd79ae91e4bc375cbbbeb4"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "3c7411ec679768a8242a258312840fd04851f157ca61990164d482ec5039d288"
    decision: same-version
  - root: "event:llm/retry"
    previous: "2026-09-14-image-offload"
    after: "e3266602a4758a971fa2d4e350f5464430860ea20de0848b513709d9a74e70a2"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-09-16-session-format-v4"
    after: "56cc1f1469ca4ef499feb7278b6e0e4c2dcf06e22db1c1f7bd3a37402179bb61"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older readers ignore the unrecognized optional property while preserving the surrounding failure record: the required message and machine-routing code are unchanged, so replay, recovery truncation, and retry policy retain their meaning. New readers treat a missing serverCode exactly as before — no structured provider code was recognized — and mixed logs whose failures sometimes carry the property remain valid. No event discriminator, required property, or Session format version changes.

<a id="verification"></a>
## Verification

Focused vitest on packages/llm/llm and packages/llm/llm-pi-ai: 66 files, 1538 tests passed, including the adapter-failure normalization and provider-error mapping suites that read and write the failure payload.

<a id="dev-note"></a>
## Dev Note

None.
