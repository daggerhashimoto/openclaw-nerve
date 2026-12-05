---
version: 1
slug: "src-features-attention-attentionview-tsx"
primary_target: "src/features/attention/AttentionView.tsx"
related_targets: ["src/features/attention/slots/SlotRack.tsx","src/features/attention/slots/buildWorkingSlots.ts","src/features/attention/AttentionQuestionCard.tsx","src/features/attention/AttentionReply.tsx"]
---

# Attention Switchboard

Scope: `src/features/attention/AttentionView.tsx` and its supporting modules (`slots/SlotRack.tsx`, `slots/buildWorkingSlots.ts`, `AttentionQuestionCard.tsx`, `AttentionReply.tsx`). Mode: Operate.

Job: self-hosting OpenClaw operators returning after time away or monitoring a multi-agent fleet mid-run at the desk or on a phone. Must read and act in seconds: answer `ask_user` multi-choice prompts, exec approvals, task reviews, proposals, and failures inline (or snooze with `Later`), inspect every concurrent working slot across agents without hidden `"+N more"` overflow, catch up via a concise model-written Day Brief and thread gists, and steer any agent from the docked `Ask` input.

Constraints confirmed with the user (2026-12-05): Variant A ("Switchboard") selected from live prototype; keep inline `ask_user`/approvals/reviews, `Later` snoozing, model-written Day Brief and per-thread gists, and the pinned bottom `Ask` dock; retire the hourly-cell Facade.

## Direction contract

THESIS: One two-column Switchboard ordered by operator action on the left and live fleet execution on the right, refusing both the sparse hourly heatmap Facade and scattered duplicate chat digests.

OWN-WORLD: Nerve's established Night Light and Ruled Workbench system: room plate ground, Plate cells with world-appropriate edge light or ruled borders, Cantaloupe reserved strictly for operator ownership and work waiting on the operator (with one warm filled button per screen), live blue with spring-morphed `MorphPane` silhouettes (`thinking`, `streaming`, `tool`) for active working slots, red for failures, agent family hues on display-face names and idle panes, sentence case, and tabular mono numerals.

STORY: The operator opens Attention, sees the urgency counts and optional two-sentence Day Brief, clears the top `ask_user` prompt or approval on the warm plate (with instant Undo or `Later` snooze), glances right to verify all parallel subagent, task, cron, and chat slots in `Working slots` (stopping any runaway run inline), checks `Completed today`, or steers any agent from the bottom `Ask` window.

FIRST VIEWPORT: Header with mono counts (`failing · waiting on you · working slots · later`), `Hide/Show day brief`, Refresh, `?`, and the collapsible Day Brief (`as of HH:MM`) or `Since HH:MM` clauses. Below, a `minmax(0, 1.35fr) minmax(22rem, 1fr)` desk grid: left holds `Needs you` led by the single warm-button `AttentionQuestionCard` or `StartHerePlate`, followed by two-line rows, folds, `Later`, the completed trail (`Done today`, `Earlier today`, `Since you looked`, filterable by `All | Tasks & Crons | Chats`), and the sticky multi-agent `AskBox`; right holds the sticky `Working slots` rack (`List | Grid` switch, per-agent Plate groups with context %, automatic 2-up shard grid at 4+ slots, inline task `Stop`, and a quiet `N idle` footer). Phones show one scroll organized by work instead: the date and counts, the lead decision on the warm card, `Also waiting` cards, `In motion`, `Free now`, `Landed today`, and the docked `AskBox` (no tabs; jumps scroll).

FORM: Switchboard, seed: none (pinned) "I'm feeling A".

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
