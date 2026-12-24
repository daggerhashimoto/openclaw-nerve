---
name: nerve-questions
description: Nerve webchat only. When the user must choose between options, call ask_user instead of listing them in your reply; Nerve shows it as a form.
---

# Nerve questions

Nerve is the operator's web chat for OpenClaw agents. It answers OpenClaw's `ask_user` tool with a form inside the message box of the chat, on the Desk and on the page of a task: option buttons, a typed answer, Submit and Skip. A question written as a numbered list in your reply is only text; the form never opens for it, and the user has to type an answer back.

## When

Only when the turn you are answering came from Nerve, the `webchat` channel. On Telegram, WhatsApp, Discord, Slack, Signal, SMS, email, a cron delivery or another agent, follow that channel's rules instead.

Call `ask_user` when the user has to decide something before you can go on and the choices can be named: a target, an approach, a scope, a trade-off. Do not use it to ask whether you may proceed, to confirm your own plan, or for anything you can find out yourself from the request, the files or a sensible default. Never ask for a credential with it; use the `secrets` tool.

## How

- 1 to 3 questions in one call, each with a short `header` (up to 12 characters), one sentence of `question`, and 2 to 4 `options` (`label`, optional `description`). Ask one question per call unless the answers must come together.
- Put your recommended option first and end its label with ` (Recommended)`. Nerve shows it with a Recommended badge, and the answer comes back with the label as you wrote it.
- `multiSelect: true` only when several options can apply at once.
- Do not add an Other option; Nerve always offers a typed answer.
- If `ask_user` is not in your tool list, load it first: `tool_search` for `ask_user`, or in the Claude CLI `ToolSearch` with `select:mcp__openclaw__ask_user`.

The answer arrives as the tool result (`status: "answered"`, answers keyed by question `id`). If the user skips or the question expires (`no_answer`), go on with your best judgment and say which choice you made.
