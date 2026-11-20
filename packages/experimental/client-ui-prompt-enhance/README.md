---
description: "Rewrite the composer draft into a clearer prompt through one auxiliary model call, guarded against silent overwrite."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-prompt-enhance

English | [中文](README.zh.md)

## Summary

One composer control rewrites the current draft into a clearer, better-structured prompt through a single auxiliary model call on the default route. The enhancement edits text only; it never performs the task inside the draft. An unchanged draft is replaced in one undo step, while a draft edited during the call keeps the user's text and asks before applying. The draft reaches the model and both the request and result are retained in the Session log.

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

Enable the [prompt-enhance bundle](../prompt-enhance-bundle/README.md) in Plugins; the control is absent until then. With a Session open, a toolbar button appears before the submit action. Clicking it captures the trimmed draft, sends it to the model, and replaces the draft with the rewritten prompt when the draft is unchanged. When the draft changed during the call, the control keeps the user's text and offers Replace anyway or Discard. The plugin fields are `maxInputChars`, `maxOutputTokens`, and `timeoutMs`; the generated [configuration catalog](../../../docs/config-catalog.md) owns their complete schema.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The browser registers one occupant in the `conversation.input.right` list Slot. The component reads the draft and its revision through the standard `useInput` selector and calls the Host through the generated `/remote` contribution mounted only while the bundle is enabled. Enhancement rewrites the whole draft, so the revision captured at click time is compared on return: an unchanged draft calls `inputActions.setDraft`, while a changed one enters an explicit conflict state rather than overwriting the user's edits.

The Host `promptEnhance` controller extends `TypertRemoteService`. `enhance` trims the draft, enforces `maxInputChars`, resolves the live Session, and reads the route from `ctx.agentDefaultModel.currentSelection()`. It retains the exact system prompt, wrapped draft, route, and token cap as a `plugin:client-ui-prompt-enhance/request` record before dispatch, then prepares one call through `ctx.llm.prepareCall`, streams it into a `BlockAssembler` under a `deadline`, accepts only a `stop` finish, and retains the trimmed text as a `plugin:client-ui-prompt-enhance/result` record before returning it. The call never activates or submits to the Agent. Failures omit the draft and the provider response.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Prompt-enhance bundle](../prompt-enhance-bundle/README.md) — the switchable composition.
- [Conversation input slots](../../../docs/subsystems/slots.md) — composer contribution lifetimes.

-----

<a id="model-experience"></a>
## Model Experience

### Auxiliary enhancement request

#### What the model sees

The model receives a fixed system instruction to rewrite a prompt draft without acting on it, plus one user message that carries the trimmed draft inside explicit delimiters. The controller records and dispatches those exact values; the draft is text to improve, never a task to run. The route follows `ctx.agentDefaultModel.currentSelection()`, so the same default provider and model as a new Session's first request produce the enhancement.

#### Token effect

One additional model request per click, bounded by `maxOutputTokens` and the `timeoutMs` deadline. It is separate from the main agent request and adds no enhancement text or framing to agent history. The main conversation keeps its configured thinking mode; reasoning a model spends reduces the output budget available for the rewritten prompt.

#### KV Cache effect

No main-request invalidation. The fixed system instruction can share a prefix across calls; the wrapped draft varies per request, so auxiliary reuse depends on how the provider frames successive drafts.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Enhancement requires a live Session to record the model-visible call; without one the control reports an unavailable-Session failure rather than dispatching an unlogged request.
- The rewrite may change the draft's structure or wording. A single click replaces the whole draft as one undo step; a draft edited during the call is never overwritten silently.
- No streaming preview, per-selection enhancement, or history of past rewrites is exposed.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
