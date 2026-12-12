# `@openclaw/gateway-protocol` 2026.12.6 against the sidecar

Written by the conformance group (see [conformance.md](conformance.md), "OpenClaw publishes a new `@openclaw/gateway-protocol`"). The sidecar's vendored schema files come from 2026.12.2. This is what 2026.12.6 changes for the sidecar and for Nerve, and what to do about it.

Method: `hs09-protocol-release.ts 2026.12.6`, which compares the release's `protocol.schema.json` with every vendored file (the core subset and each group's schema file), and a definition-by-definition diff of the two releases. Nerve's calls were checked on `master` at `35e6202` (2026-12-10).

**In short:** nothing in 2026.12.6 breaks the sidecar or Nerve. The seven new methods are ones Nerve does not call. The seventeen changed definitions only add optional fields or widen a type. Every frame and payload the sidecar sends still validates against 2026.12.6, and Nerve sends none of the new fields. The drift guard fails only because the vendored files name 2026.12.2.

## The seven new methods

None of them appears anywhere in Nerve's `src/` or `server/` at `35e6202` (no call, no literal, no check of the advertised list). The manifest lists only methods Nerve uses, so none goes into it now; the drift scan fails the day Nerve starts calling one. The verdict says what the sidecar should do then.

| Method | Scope | What it does (from its params and result) | Nerve calls it | Verdict for v1 |
|---|---|---|---|---|
| `chat.pendingInputs.own` | `operator.sessions.read` | Claims inputs queued for a session (`sessionKey`, one `inputId` or up to 100 `inputIds`, `before`): the pending-input queue behind steering a running turn. | No | `v1-out` if called: Hermes has no queue of pending inputs to claim. Its steer (`POST /v1/runs/{id}/steer`) is applied at once. |
| `mcp.authStatus` | `operator.read` | Lists the gateway's MCP servers with their authorization state (`authorized`, `requires-authorization`, `pending-authorization`, `unauthenticated`) and a `recheckAfterMs`. | No | `v1-out` if called: Hermes' API reports no MCP authorization state. |
| `session.members.setAccess` | `operator.write` | Sets a member's access to a shared session (`identityId`, `access`: `read`, `suggest` or `send`). | No | `v1-out` if called: a Hermes session has one owner, with no members. |
| `sessions.catalog.route` | `operator.sessions.read` | Maps a route segment or catalog id to an external session catalog and the method names that list, read, resolve and continue it. | No | `v1-out` if called: the sidecar has no external session catalogs. Every Hermes session is already in `sessions.list`. |
| `templates.add.status` | `operator.admin` | The status of adding an OpenClaw Template to an agent (`unknown`, `running`, or `settled` with its outcome). | No | `v1-out` if called: Templates are an OpenClaw feature. |
| `templates.drafts.signIn` | `operator.admin` | The sign-in step of publishing a Template draft. | No | `v1-out` if called: as above. |
| `worktrees.sessionOwners` | `operator.write` | Maps up to 128 session keys to the sessions that own their git worktrees (key, agent, label, board face). | No | `v1-out` if called: Hermes manages no git worktrees for its sessions. |

## The seventeen changed definitions

Sixteen are in the vendored files on this branch. The seventeenth, `SessionRow`, is in the sessions group's schema file on its own branch. Each change only adds an optional field, adds a value to a union, or lets a field be `null`. Nothing becomes required, and nothing is renamed or removed.

| Definition | Change | Vendored in | The sidecar sends or reads it | Effect |
|---|---|---|---|---|
| `HelloOk` | Optional `snapshot.health.deliveryQueues.failed[].oldestUnresolvedAt` and `retainedCount`. Optional `snapshot.presence[].user.isGuest`. | core subset, conformance, security | Sends it, with `presence: []` and `health: {}` (`src/protocol/handshake.ts`) | None. Valid under both releases. |
| `ChatSendParams` | Optional `expectedSessionId`, `useTalkSettings`, `widgetPrompt`. Optional `mentions[].access` and `systemInputProvenance.sourceRelation`. | core subset | Reads it (`chat.send`) | None today: Nerve sends none of these. The chat core ignores fields it does not read. If Nerve starts sending `expectedSessionId`, the chat core should honour it (see the follow-ups). |
| `ChatHistoryParams` | Optional `restoreRange: {startMessageId, fallbackLimit}`. | core subset | Reads it (`chat.history`) | None today: Nerve does not send it. If it does, the sidecar answers a normal tail, the same as an older gateway would. |
| `AgentParams` | Optional `inputProvenance.sourceRelation`. | models and status | Reads it (`agent`) | None: Nerve's server does not send it. |
| `CronJob`, `CronAddJobResult`, `CronAddResult` | `payloadSource` widened from one object to a union that adds `{kind: 'scriptCopy', runAsProfileId?}`. `state.autoDisabled.reason` gains `account-unavailable`. Optional `state.oneShotEnded`. | crons | Sends them (`cron.list`, `cron.add`, `cron.update`) | None. The sidecar's jobs carry no `payloadSource` and no `autoDisabled`, so they validate under both releases. |
| `CronAddParams` | Optional `activationPending`. | crons | Reads it (`cron.add`) | None today: Nerve does not send it. If it does, the crons group refuses it as an unknown field (`methods/cronJobs.ts` `checkKeys`). |
| `QuestionRecord`, `QuestionGetResult`, `QuestionListResult`, `QuestionRequestParams` | Optional `message` (up to 65,536 characters). | questions | Sends the records (`question.list`, `question.requested`) | None. Nerve's question code does not read `message`. |
| `SessionRow` | Optional `invitedAccess` and `invitedPermission`. | sessions (its branch) | Sends it (`sessions.list`) | None. The sidecar's rows carry neither field. |
| `SessionsCreateParams`, `SessionsSendParams` | Optional `mentions[].access`. Optional `widgetPrompt` on create. | sessions | Reads them | None today: Nerve does not send them. If it does, the sessions group refuses them as unsupported (`refuseUnsupported`). |
| `SessionsDeleteParams` | `expectedSessionId` may be `null`. | sessions | Reads it | None. The sessions group already treats `null` as absent (`optionalString`). |
| `SessionsPatchParams` | `expectedLifecycleRevision` may be `null`. Optional `archiveUndoToken`, `requestArchiveUndo`, `expectedArchivedAt`. | sessions | Reads it | None today: Nerve sends none of the new fields. A `null` revision is already skipped. If Nerve sends the archive-undo fields, the sessions group refuses them as unsupported. |

No Nerve version breaks against a sidecar built on either release. Nerve speaks protocol v4 with its own types and vendors no protocol schema. On `master` at `35e6202`, none of the fields above is sent or read, except `expectedSessionId` and `expectedLifecycleRevision` on `sessions.patch` (`src/lib/nativeModelSelection.ts:180-181`). Those were already in 2026.12.2, and Nerve sends them only after an OpenClaw native-runtime refusal, which the sidecar never gives.

## Recommendation

**v1 targets protocol v4, tested against 2026.12.6, with 2026.12.2 kept as the floor.** The sidecar's frames already validate against both releases, so v1 supports both.

- Move the vendored files to 2026.12.6 in one coordinated change. Otherwise the drift guard keeps failing on the release OpenClaw gateways now run, and a real change in the next release would be lost in that noise.
- Each group regenerates only its own file with `scripts/extract-group-schemas.mjs … 2026.12.6 <group>`. The foundation regenerates the core subset. The conformance group regenerates the method names (`hs09-protocol-release.ts 2026.12.6 --write-names`).
- The release check then passes, and `vendoredReleases` confirms that every file names 2026.12.6.
- To keep the floor tested, run `hs09-protocol-release.ts 2026.12.2 --test` before each release. It still reports the differences, which are now in the other direction.

Which code vendors which schema:
- **Nerve master** (`35e6202`, and `6f97c7f` where this work started) vendors none and has no dependency on `@openclaw/gateway-protocol`.
- **The sidecar** vendors 2026.12.2: the core subset since the foundation's `37e5573`, each card's file on its own branch, and the method names on this branch.

## Required changes, by card

All of them only regenerate vendored files; no code change is needed for 2026.12.6. They are made together, in the one coordinated schema change scheduled for wave 2 (integration), not card by card.

| Card | Change |
|---|---|
| Foundation | Regenerate `test/fixtures/protocol-subset.schema.json` (`ChatSendParams`, `ChatHistoryParams`, `HelloOk`). |
| Sessions | Regenerate `sessions.schema.json` (`SessionRow`, `SessionsCreateParams`, `SessionsSendParams`, `SessionsDeleteParams`, `SessionsPatchParams`). |
| Roster, models, status | Regenerate `models.schema.json` (`AgentParams`). |
| Crons | Regenerate `cron.schema.json` (`CronJob`, `CronAddJobResult`, `CronAddResult`, `CronAddParams`). |
| Questions | Regenerate `questions.schema.json` (the four `Question*` definitions). |
| Conformance | Regenerate `conformance.schema.json` (`HelloOk`) and `hs-09.method-names.json`. |
| Security | Regenerate `security.schema.json` (`HelloOk`). |
| Approvals, usage, session events, tools | Regenerate their files too, for the release they name: none of their definitions changed, but every vendored file must name the same release (`hs09-drift.test.ts` checks it). |

Follow-ups for when Nerve adopts a 2026.12.6 field (not needed for v1):
- **`chat.send` `expectedSessionId`** (chat core): refuse the send when the key's current Hermes session is not the expected one, instead of ignoring it.
- **`chat.history` `restoreRange`** (chat core): answer the window that starts at `startMessageId`, or fall back to `fallbackLimit` entries.
- **`sessions.patch` archive undo** (sessions): keep refusing it. Hermes' `archived` flag has no undo token.
- **`QuestionRecord.message`** (questions): could carry the text Hermes adds to a clarify prompt (`Reply "skip" to skip this question.`), separately from the question itself.
