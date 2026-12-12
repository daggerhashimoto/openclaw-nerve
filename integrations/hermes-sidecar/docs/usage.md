# Usage

Written by the usage group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

| Method | Hermes behind it | Nerve reads it in |
|---|---|---|
| `sessions.usage` | `GET /api/sessions?include_children=true` (the token and cost columns of each session row), paged | the usage panel (`/api/tokens`, `server/lib/gateway-usage.ts`) |
| `sessions.usage.logs` | `GET /api/sessions/{id}/messages` (`order=latest`) | the Desk's hourly activity (`server/lib/attention-activity.ts`) |
| `usage.status` | nothing: Hermes has no plan limits | the plan limits section of the usage panel |

Hermes v1.0.0 has no usage endpoint. What it knows about usage is held per session, in columns of the session row (`gateway/platforms/api_server.py:2438`). Every number the sidecar reports comes from those columns. Nothing is estimated or filled in by the sidecar.

## What each number is

| Nerve shows | Hermes column | Notes |
|---|---|---|
| Input tokens | `input_tokens` | Prompt tokens not read from or written to the cache. |
| Output tokens | `output_tokens` | Completion tokens. `reasoning_tokens` is a part of them, not extra. |
| Cached tokens | `cache_read_tokens` | |
| Cache writes | `cache_write_tokens` | |
| Total tokens | input + output + cache read + cache write | The same sum Hermes and OpenClaw use. |
| Messages (per row in the panel) | `api_call_count` | Model calls. This is what OpenClaw counts there too (usage entries, one per call). |
| Cost | `estimated_cost_usd`, else `actual_cost_usd` | Only when Hermes holds a price. See below. |

### Cost Hermes does not know

When Hermes has no price for a provider (OpenCode Go, for example), it stores `estimated_cost_usd: 0.0` and marks the session `cost_status: "unknown"` in its database. The API returns the 0.0 but not the `cost_status`. So the sidecar reads a session as having unknown cost when it made model calls and both cost columns are zero or empty.

Such a session's tokens are counted. Its cost is not counted as $0. Its model calls are reported as entries with no price (`missingCostEntries`). Nerve then marks the totals incomplete and says "N messages have no price and count as $0". The spend figure covers only sessions Hermes priced.

A route that Hermes bills as included in a subscription also stores 0.0, and the API cannot tell it apart. It is also reported as having no price.

### One row: Hermes

The usage panel shows a single row, "Hermes", with all the tokens and cost. Nothing the sidecar can read says which model or provider a turn ran on:

- A session row's `model` is the first model Hermes accounted for the session, and it stays so whatever later turns run on. Turns change model freely: Nerve's picker sends a model with each run, and the CLI has `/model`.
- Message rows carry no model.
- A run's status echoes the model it was asked for, and its served `runtime` is empty.
- Hermes' per-model table (`session_model_usage`) is not in the API.
- The API returns no `billing_provider`.

Filing each session under its recorded model put a conversation that alternated two models entirely under the first one. So the report has no split at all: `byProvider` has the one `hermes` row, `byModel` is empty, and session rows carry no `model`. The totals are not affected.

### Which days a session counts in

Hermes keeps one running total per session, not per day. The sidecar counts a session's whole total on the day the session started. Hermes' own dashboard and `hermes insights` use the same rule (`persistence/sqlite/conversation/usage_analytics.py`, `WHERE started_at > ?`), so the numbers match Hermes' own.

The consequence: a conversation that started before the range does not appear in it, even if it was used today. This includes a long-lived `agent:hermes:main`. Its usage stays on the day it began. A rotated conversation (compression with `in_place: false`) starts a new session, and each segment counts on its own start day.

Each session row counts once. Compression segments, forks and delegate runs are separate rows with their own totals, and they are all included (`include_children=true`). Without that flag, Hermes lists a rotated conversation as its tip carrying the root's totals, and the tip's own usage is missing.

### The context meter

The context meter is not fed by these methods. It reads `totalTokens` and `contextTokens` from `sessions.list` rows. Hermes' API has no figure for how full a session's context is now. Its run `usage` and its session columns are running sums over every call, not the size of the last prompt.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_USAGE_CACHE_MS` | `30000` (0 to 600000) | How long one read of Hermes' session list answers `sessions.usage` requests. Nerve asks for several ranges and polls, so they share one read. `0` reads every time. |
| `HERMES_SIDECAR_USAGE_MAX_SESSIONS` | `5000` (200 to 50000) | The most sessions one read takes in. Past it the report says it may be short (`cacheStatus.status: "partial"`, `partial.reason: "session-limit"`). Nerve shows that as an incomplete total. |

Nothing has to be set in Hermes' own config.

## Behaviour

| Case | Behaviour |
|---|---|
| Nerve's request (`agentScope: "all"`, `startDate`/`endDate`, `mode: "specific"`, `timeZone`) | The dates are whole days in that time zone, both inclusive. `mode: "gateway"` uses the sidecar host's zone, `utcOffset` is read as OpenClaw reads it, and with no mode the days are UTC. Without dates, `range` (`7d`, `30d`, `90d`, `1y`, `all`) or the last 30 days. |
| How much of Hermes' list is read | Hermes lists sessions newest activity first. The read stops at the first page (200 sessions) with nothing active since the range began. A short range reads the recent part of the list, and a poll never reads every session. |
| Several ranges, or polling | One read is cached for `HERMES_SIDECAR_USAGE_CACHE_MS`. A shorter range is answered from a deeper read. Concurrent requests share one read. |
| `key` | That conversation's usage: its current Hermes session and the compression segments before it (a parent that ended with `end_reason: "compression"`). A fork's parent is another conversation and is not included. The 8 newest segments are read. When the conversation has more and one of them could fall in the range, the report says it may be short (`cacheStatus.status: "partial"`, `partial.reason: "chain-limit"`). |
| `agentId` of another agent | An empty report. |
| `limit`, `offset` | Page the `sessions` rows of the answer (50 unless asked, 1000 at most). The totals cover the whole range. |
| `query`, `selectedDays`, `selectedHours`, `selectedSessions`, `recentKeys`, `sort`, `sortDirection`, `creatorKey`, `projection` | Refused with `INVALID_REQUEST`. Ignoring a filter would return unfiltered totals that look filtered. |
| `groupBy`, `includeHistorical`, `includeContextWeight` | Accepted. Every row already stands alone, and Hermes has no context weight. |
| Hermes fails while the list is read | The call fails (`UNAVAILABLE` for a 5xx or no answer), and nothing is cached. Nerve keeps showing its last good reading. The error is never answered with an empty report, and it never reads as an unknown method, which Nerve would answer with its transcript scan. |
| `sessions.usage.logs` | The newest `limit` entries (200 unless asked, 1000 at most), oldest first, timestamps in ms. User, assistant and tool rows only. A tool call is written `[Tool: name]` and a tool result follows `[Tool: name]` / `[Tool Result]`, as OpenClaw writes them. Each text is cut at 2000 characters. Past 1,000,000 characters in one answer, older entries keep their time and role and their text becomes `…`. Entries carry no `tokens` or `cost`, because Hermes keeps none per message (`token_count: null`). Rows that are not entries (`session_meta`, empty hidden rows) are read past. At most four rows per entry asked for are read (at least 1000). If those rows hold fewer entries than asked, while the transcript goes on, the call fails with `UNAVAILABLE`. A shorter answer would tell Nerve it had the whole transcript, and the Desk would show the hours before it as quiet. Nerve counts a session it cannot read as no data instead. |
| `sessions.usage.logs` for a conversation with no Hermes session, or one Hermes deleted | `{logs: []}`, also when Hermes deletes it between two pages of one read. |
| `usage.status` | `{updatedAt, providers: []}`, OpenClaw's own answer when no provider has a plan. Nerve caches it for a minute and shows no plan limits section, unless Nerve's host has a Claude or Codex login of its own. |

## Left out

- **Auxiliary usage.** Title generation, compression, smart approvals, vision and background review are recorded by Hermes in a table the API does not expose (`session_model_usage`, with `task` set). Their tokens and cost are in no number here, so totals can be lower than Hermes' own dashboard, which adds them.
- **Hidden and archived sessions, and deleted ones.** Hermes' session list leaves out hidden and archived sessions (a pinned archived one excepted), and a deleted session is gone. Their usage is not counted. This includes the throwaway sessions of Desk summaries (`agent`), which are deleted after the run.
- **Per-day splits within a session.** See "Which days a session counts in".
- **A split by model or provider.** See "One row: Hermes". Usage by model needs Hermes to expose its per-call usage (`session_model_usage`) or a served model per run.
- **The billing kind.** The provider and `cost_status` are not in the API. The row is billed per token as far as Nerve can tell.
- **Error counts.** Hermes keeps none per session. The report has no error count, and Nerve shows none.
- **Plan limits and quota windows.** Hermes has no notion of them.
- **`usage.cost`, `sessions.usage.timeseries`.** Nerve does not call them. They stay unadvertised.
- **Partly priced sessions.** A session where some calls had a price and some did not has a positive estimate. The API cannot show the unpriced part, so it is taken as priced in full.
