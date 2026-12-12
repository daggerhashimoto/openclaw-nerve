# Crons

Written by the crons group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

Nerve's Crons tab on Hermes' own scheduler. Six methods, all on Hermes' jobs API (`/api/jobs`):

| Method | Scope | Hermes calls |
|---|---|---|
| `cron.list` | read | `GET /api/jobs?include_disabled=true` |
| `cron.runs` | read | `GET /api/jobs?include_disabled=true`, then `GET /api/sessions?source=cron` (pages of 200) |
| `cron.add` | admin | `POST /api/jobs` |
| `cron.update` | admin | `GET /api/jobs/{id}`, then `PATCH /api/jobs/{id}` with the changed fields only; when `enabled` changed, `GET /api/jobs?include_disabled=true` (no other job named like the id) and `POST .../pause` or `.../resume` |
| `cron.remove` | admin | `GET /api/jobs/{id}`, `GET /api/jobs?include_disabled=true` (no other job named like the id), then `DELETE /api/jobs/{id}` |
| `cron.run` | admin | `GET /api/jobs/{id}`, `GET /api/jobs?include_disabled=true` (no other job named like the id), then `POST /api/jobs/{id}/run` |

Hermes is the one scheduler of record. The sidecar keeps no copy of a job, mirrors nothing into any other scheduler, and runs no timer that fires a job. It sends no `cron` events (Nerve does not listen for them).

Sessions that cron runs make (`source: "cron"` in Hermes) get keys of their own, `agent:<agent>:cron:jobs:run:<session id>`, which Nerve files as cron runs rather than as conversations. A run made by a Hermes older than 1.0, whose session id names its job (`cron_<job id>_<time>`), is filed under that job instead: `agent:<agent>:cron:<job id>:run:<session id>`. The job of a 1.0 run is not in its session row and its title only names it once the run has ended, so a run first seen while it runs could not be filed under its job; one room for all of them keeps every run's key the same from first sight on. `cron.runs` links each run to its job.

When Hermes answers `501` ("Cron module not available") or `404` on `/api/jobs` at startup, the group is off: the methods are not advertised and Nerve's Crons tab shows its "unknown method: cron.list" notice. When Hermes cannot be asked at startup (down, slow), the methods stay advertised and each call reports what Hermes answers then.

## How a job translates

Hermes' jobs, including the ones made in Hermes' own apps, CLI or by its agent, are listed up to a limit of 2000. Hermes returns every job in one answer; the sidecar keeps the first 2000 it can show and says so with `truncated: true` on `cron.list`, whose `total` and paging then cover those 2000 only. A job past the limit, wherever it was made, does not appear in Nerve's Crons tab; `cron.update`, `cron.remove`, `cron.run` and `cron.runs` still reach it by its id. A job whose id is not 12 hex characters (a hand-edited jobs file) is listed with a note in `description`; Hermes' API cannot address it, so every action on it answers "not found". An id listed twice is listed once: Hermes' API reaches only the first.

Apart from the 2000 rows, the sidecar reads at most 32 MiB of any answer, and Hermes sends its whole job list in one. A larger list cannot be read at all: `cron.list` and `cron.runs` for every job answer `UNAVAILABLE` and say why. What goes by a job's id still works: editing its fields, and `cron.runs` for that job (its last run, with no runs linked by title). Removing, pausing, resuming and running need every job's name (below), so they are refused, not sent unchecked.

Hermes stores most of a job's fields as it was given them, and a jobs file can be edited by hand, so every field is read by its type: a value of another type is read as Hermes itself reads it, or left out, and never fails the list. A job is OpenClaw's `CronJob`:

| OpenClaw | Hermes | Notes |
|---|---|---|
| `id` | `id` | 12 lowercase hex characters. Any other id is "not found" without asking Hermes. |
| `name` | `name` | At most 200 characters. A new job without a name is named from its prompt's first 50 characters, as Hermes' own create does. |
| `schedule {kind: "cron", expr, tz}` | `schedule {kind: "cron", expr}` and the job's `timezone` | Five fields only. Without `tz` the job follows the Hermes profile's zone. A change to the zone alone sends only `timezone`, so Hermes keeps its own wording of the schedule. A zone a job pins on an interval or a one-shot is named in `description`, and a cron schedule saved without a zone does not clear it. |
| `schedule {kind: "every", everyMs}` | `schedule {kind: "interval", minutes}` | Whole minutes only (Hermes counts intervals in minutes, from the last run). Written as `every <N>m`. |
| `schedule {kind: "at", at}` | `schedule {kind: "once", run_at}` | An ISO time with a zone offset or `Z`, on the calendar (February 29 of a common year is refused, not moved to March 1). Hermes refuses one more than 120 s in the past. Nerve's dialog shows the time to the minute; a time sent back that is the stored one cut to the minute counts as unchanged, so Hermes' exact time, seconds included, is kept. So a direct call cannot move a one-shot to the start of its own minute. In the hour a daylight-saving change repeats, Nerve's dialog reads a time shown back as its first occurrence, so saving a job set for the second one moves it an hour earlier; the sidecar cannot tell that from a real edit. |
| (read) | Hermes phrases: `every monday 9am`, `weekdays at 9am`, `in 45m`, `30m` | Hermes stores these as a cron expression, an interval or a one-shot, and they read as such. An edit that leaves the schedule as it is does not send it back, so Hermes keeps its own wording. |
| `payload {kind: "agentTurn", message}` | `prompt` | At most 5000 characters. |
| `payload.model` | `model` and `provider` | Read as `<provider>/<model>`. Hermes' jobs API cannot set a model, so a new job cannot have one and an edit can only keep the one it has. |
| `sessionTarget: "isolated"` | every job | Each run is a new Hermes session of its own. |
| `wakeMode: "now"` | every job | |
| `delivery {mode: "none"}` | `deliver: "local"` | The result stays in Hermes; nothing is sent anywhere. Read as Hermes reads it: absent, null, `""` or an empty list is local; a list of targets is those targets; anything else is not local. |
| `delivery {mode: "announce"}`, no target | any other `deliver` (`origin`, `telegram:<chat>`, ...) | Shown without a target, and the target is named in `description`. Saving it back unchanged keeps the job's delivery; choosing "keep it inside" sets `deliver: "local"`. |
| `enabled` | Hermes' pause and resume | The same calls Hermes' own apps use, so the pause shows there as a pause. Read as whether Hermes' scheduler may fire the job: `enabled` by Python's truth (absent is on) and no pause marker. A job switched on that still carries a pause marker reads as off, with that in `description`. |
| `state.nextRunAtMs` | `next_run_at` | A queued "run now" shows as due now. |
| `state.lastRunAtMs`, `lastRunStatus` (and `lastStatus`), `lastError` | `last_run_at`, `last_status`, `last_error` | `ok`, `error`; `delivery_failed` and `delivery_queued` are `ok` (the turn finished); `cancelled` and `suppressed` are `skipped`; `blocked_config` is `error`; anything else is left out (unknown). |
| `state.consecutiveErrors` | `failure_streak` | |
| `state.lastDeliveryStatus`, `lastDeliveryError` | `last_delivery_error`, `last_status: "delivery_failed"` | `not-delivered` when delivery failed, `not-requested` for a job that keeps its result inside. |
| `createdAtMs` | `created_at` | |
| `updatedAtMs` | the latest of `created_at`, `paused_at`, `last_run_at` and a queued run-now | Hermes keeps no update time. |
| `description` | what OpenClaw's shape has no field for | In words: skills, a script, a monitor, a delivery target, a repeat count, other jobs' output as context, a tool limit, a working directory (never its path), a reasoning effort, a pinned zone the schedule does not show, a pause reason or a pause marker, a finished job, a schedule the sidecar cannot read, an id Hermes' API cannot address. |

A job with no prompt (one that runs skills or a script only) shows a placeholder as its prompt, such as "(no prompt: this Hermes job runs the skills daily-digest)". It cannot be given a prompt from Nerve; that is refused.

## What is refused

Fields with no exact Hermes equivalent are refused on write with `invalid cron.add params: <field> ...` (or `cron.update`), never dropped:

| Field | Why |
|---|---|
| `payload.kind: "systemEvent"` (Nerve's "Main thread event") | A Hermes job always runs an agent turn in a session of its own. |
| `sessionTarget` other than `isolated`, `sessionKey` naming a conversation | A Hermes job is not bound to a conversation. |
| `wakeMode: "next-heartbeat"` | Hermes has no heartbeat. |
| `agentId` naming another agent | One sidecar fronts one Hermes profile. `main` is taken as this agent, because Nerve's dialog targets `agent:main:main` for every new job. |
| `payload.model` on a new job, or a different one on an edit | Hermes' jobs API cannot set it (`api_server.py:3244`). |
| `payload.thinking`, `timeoutSeconds`, `toolsAllow`, `fallbacks`, `lightContext` and the other payload options | No equivalent, or not settable through the jobs API. |
| `delivery.mode: "announce"` with a channel or recipient, `webhook`, `failureDestination` | Where a Hermes job delivers is set in Hermes. |
| `schedule.everyMs` not a whole number of minutes, `schedule.anchorMs` | Hermes counts intervals in minutes from the last run. |
| A cron expression with six fields, or `staggerMs` | A sixth field means seconds to OpenClaw and something else to Hermes; Hermes runs a job at its exact time. |
| `schedule.at` without a zone offset | Its meaning would depend on where it is read. |
| `schedule.kind` `on-exit`, `stream`, `event` | Hermes schedules at, every and cron only. |
| `deleteAfterRun`, `description`, `pacing`, `activeHours`, `idleOnly`, `trigger`, `failureAlert`, `state`, `displayName`, `owner` | No equivalent. Hermes keeps a finished one-shot job until its own retention sweep. |
| `expectedConfigRevision`, `expectedProcessInstanceId` | Hermes keeps neither. |

Hermes' own refusals (an unknown time zone, a one-shot in the past, an unparseable schedule) come back as `INVALID_REQUEST` with Hermes' words.

## Behaviour

| Case | What happens |
|---|---|
| Save on an edit that changed nothing | No write to Hermes. The job, including Hermes' own wording of its schedule and the exact time of a one-shot, stays as it was. Options Hermes has no equivalent for are still refused, even when sent with an unchanged schedule. |
| An edit of a job made in Hermes' app | Only the changed fields are sent; Hermes merges them (`cron/jobs.py:2093`), so skills, delivery, repeat count, model and the rest stay. |
| Switch off / on | Hermes' pause / resume. Resuming a recurring job whose slot passed while it was paused keeps that slot due, and Hermes' own catch-up policy decides whether it fires once or is skipped, as with Hermes' own resume. |
| A change and a switch in one save | The change first, then the switch. If the switch fails after the change was saved, the error says so. |
| Two changes to one job at once | `cron.update`, `cron.run` and `cron.remove` on one job run one after another in the sidecar, each from its read of the job to its last write. A pause sent while a run request is on its way is applied after it and stands; a run asked for while a pause is on its way sees the job paused and is refused. Past 16 waiting on one job, or 256 jobs at once, a call is refused as busy (retryable). A call that waits longer than `HERMES_SIDECAR_CRON_QUEUE_WAIT_MS` (4 s) for the one before it is refused unstarted (retryable): Nerve's server gives up on a gateway call after 10 s, and a change its caller takes for failed must not be made after. A call that has started is not stopped. Changes made outside the sidecar (Hermes' own apps or CLI, another sidecar) are not ordered with these. |
| An id that is also another job's name | Hermes' delete, pause, resume and run find a job by its exact id, else by a job named like the id in any case; get and update use the id only. So the sidecar first reads the job by its id (not found: Hermes is not asked to act), then every job: while another job carries the id as its name, removing, pausing, resuming and running the job are refused with a message to rename that job (an edit of other fields still goes through). When the whole list cannot be read, those calls are refused. What remains: if, between that read and the call, this job is removed outside the sidecar and another job named like its id appears, Hermes acts on that one; Hermes has no call by id only. For a pause, resume or run, Hermes' answer then names that other job, and the sidecar reports that Hermes acted on another job instead of confirming the change. A removal cannot be checked so: Hermes answers it with `{ok: true}` and no job (its store returns only whether it removed one), so the sidecar cannot tell which job was removed. |
| A write whose answer was lost | When Hermes does not answer, a gateway in front of it fails (502 to 504), its answer cannot be read, or it answers a pause, resume, run or edit about another job, the sidecar does not know whether the write happened. It says so, `UNAVAILABLE` "Hermes did not confirm that it ...; it may have. Refresh before trying again.", for creating, saving, pausing, resuming, running and removing. So does a 500 from creating, saving or removing: Hermes answers its refusals there with 400 or 404, and a 500 is an exception that can come after it saved (a removal is saved before the job's output folder is cleared). A removal answered with anything but `{ok: true}` is unconfirmed too. Pause, resume and run answer their refusals with a 500 whose text starts "Cannot": those are refusals; any other 500 there is unconfirmed. Every other error answer means the write did not happen. |
| Run now | Answers `{ok: true, enqueued: true, jobId, nextRunAtMs}` once Hermes has queued it. Hermes' scheduler starts it within a minute (its ticker runs every 60 s); the run's result shows in `cron.list` and `cron.runs` after it ends. A second "run now" before the first starts still runs it once. |
| Run now on a paused job | Refused: Hermes' run-now also resumes a paused job's schedule. Resume it, then run it. With `mode: "if-enabled"` or `"due"` the answer is `{ran: false, reason: "disabled"}`. The check reads the job, then asks Hermes to run it; Hermes' run route takes no condition on the job's state. A pause from this sidecar waits for the run request (above); one made elsewhere between the two is undone by the run. Pausing again restores it. |
| A job whose stored record is paused but shown as scheduled | Hermes' API shows a stored record with `enabled: true` and `state: "paused"` but no `paused_at` as scheduled (cron/jobs.py:543 `effective_job_state`), while its scheduler does not fire it. The sidecar sees what the API shows: such a job is listed as enabled, and run-now would switch it on for good. Hermes' own writers never store that record (each pause also sets `paused_at`); it comes from a hand-edited or older jobs file, and Hermes' scheduler turns it into a plain pause on its next due scan, within a minute while the gateway runs. Hermes' own console checks the stored record before a run; its HTTP API does not offer that. |
| Run now while a run holds the job | `{ran: false, reason: "already-running"}` (Hermes' fire claim, live for 300 s after its last heartbeat). A malformed or future-dated claim holds nothing, as in Hermes. |
| Run now with `mode: "due"` before the job is due | `{ran: false, reason: "not-due"}`. |
| Run now with `waitTimeoutMs` | A value above 0 is refused: Hermes gives no way to wait for a queued run. `0` (no wait) is accepted, and the answer comes once the run is queued, as without it. |
| A finished one-shot (or a job at its repeat count) | Listed as disabled with "finished" in `description`. Switching it on, rescheduling or running it is refused: Hermes will not run it again. |
| A job in Hermes' error state | Listed with that in `description`; run-now is refused until its schedule is fixed in Hermes. |
| A job that is not there | `INVALID_REQUEST` "Automation not found: `<id>`. List automations and retry with a current job id." with details `{code: "CRON_JOB_NOT_FOUND", jobId}`, as OpenClaw answers. |
| Hermes answers 501 later | `UNAVAILABLE` "Hermes runs without its cron module". |

### Run history (`cron.runs`)

Hermes keeps a job's full run history where only a process on its own host can read it (`cron/executions.db`, `cron/output/<job>/`). The sidecar does not read those. `cron.runs` reports what the API proves, and every answer carries `partial: true`:

- each finished session with `source: "cron"` that the sidecar can link to its job (below). Status from how Hermes ended the session (`cron_complete` is `ok`, `cron_incomplete_no_output` is `error`, `cron_suppressed` is `skipped`), start, duration, model and token counts from the session row, and the session's key so Nerve can open it;
- the job's own record of its last run (`last_run_at`, `last_status`, `last_error`), laid over the session of that run, or as an entry of its own. It is laid over a session only when that session is the job's latest to end before the stamp and ended at most 30 s before it (180 s for a job that delivers its result elsewhere, which Hermes sends first). Hermes records some runs with no session at all (a blocked configuration, a gated or script-only run), and such a run stays an entry of its own.

A cron session's row does not name its job. Its id does, but only as a hash that also covers the path of Hermes' home directory, which the sidecar does not know. Its title names the job's name at the time: Hermes titles a finished run "`<first 60 characters of the job's name>` · `<Mon DD HH:MM>`". A name is not an identity (a job can be renamed and its old name given to another), so a run is linked to a job only on evidence:

- its session id names the job (a run from before Hermes 1.0), or its title is the one Hermes writes only when it cannot title the run by name, "cron `<job id>`" with no time. A title with a time is a name, even one that looks like a job id: a job may be named with another job's id. A job with neither name nor prompt is titled by its own id, which then counts as one of its names;
- the sidecar saw that job hold the title's name both before and after the run started, and saw no other job hold it then. The sidecar records the names jobs hold each time it reads the jobs (every `cron.list` and `cron.runs`, and its own creates and edits), in its state: for each job, up to six names, each as a short hash with the first and last time it was seen. Up to 4000 jobs are kept; the oldest seen drop out;
- or the run is the job's last: the job is the only one with that name now, and Hermes stamped its last run just after the session ended (the same 30 s or 180 s).

So these runs are missing: runs of a job from before the sidecar first read it, except its last; runs between two reads across which the job's name changed; runs while two jobs held the same name; runs of script-only jobs other than the last (they make no session); runs older than the sessions read (`HERMES_SIDECAR_CRON_RUN_SESSIONS`); and, while more jobs exist than the 2000 the sidecar reads, or the list holds jobs it leaves out whose names it could not all keep (more than 100), every run not linked by its id, since no name can then be shown to belong to one job. A run whose title one of the left-out jobs could have made (a hand-edited id, an id listed twice) is not linked by its title either. A run in progress is not listed until it ends. Nerve reads `cron.list` when its workspace panel loads and every 30 s while the Crons tab is open, so in practice a job's history fills in from the first time Nerve showed it.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_CRON_RUN_SESSIONS` | `600` (50 to 5000) | The most cron-run sessions one `cron.runs` reads from Hermes, newest first by last activity. Without filters, newest first, reading stops early once no session further down can have ended later than the newest runs the page needs plus one (a session ends within 300 s of its last activity); otherwise it reads up to this bound. When it stops early, `hasMore` and `nextOffset` are right, and `total` counts the runs read so far. |
| `HERMES_SIDECAR_CRON_QUEUE_WAIT_MS` | `4000` (100 to 60000) | How long a change to a job (`cron.update`, `cron.run`, `cron.remove`) waits for one before it on the same job before it is refused unstarted. Keep it below Nerve's 10 s gateway timeout less the time a change takes. |

## Hermes configuration

Nothing beyond the API server itself. Jobs run in the Hermes gateway process (`hermes gateway run`), which runs the scheduler; a Hermes without its cron module answers 501 and the sidecar turns crons off. Cron expressions without a zone use the profile's time zone (Hermes' `timezone` setting). Hermes' capabilities document says `jobs_admin: false` even though the jobs API works with the key; the sidecar does not rely on it.

## Left out

- A run-now with a one-off extra prompt (Hermes' `prompt` on `/run`): OpenClaw's `cron.run` has no field for it.
- Setting a job's model, skills, delivery target, repeat count, script, monitor, working directory or tool limit from Nerve: Hermes' jobs API takes only name, schedule, prompt, delivery, skills, repeat, enabled and time zone, and Nerve's dialog has no field for skills or repeat. They are kept as they are and shown in `description`.
- `cron.get`, `cron.status`, `cron.history`, `cron.bind`, `cron.scratch.*`, `cron.acknowledgeFailure`: Nerve does not call them.
- `cron` events: Nerve does not listen for them.
- The full run history Hermes keeps on its own host.
