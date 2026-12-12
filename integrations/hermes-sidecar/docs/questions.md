# Questions

Written by the questions group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

When a Hermes run asks the operator something with its `clarify` tool, Nerve shows the question in its question form above the composer, and the answer goes back to the run.

| Gateway | Hermes |
|---|---|
| event `question.requested` (a QuestionRecord) | `clarify.request` on the run's event stream (`GET /v1/runs/{id}/events`) |
| `question.list` | the sidecar's pending questions, checked against `pending_controls` of `GET /v1/runs/{id}` after a restart |
| `question.resolve` with answers | `POST /v1/runs/{id}/clarify` `{request_id, execution_generation, answer}` |
| `question.resolve` with `cancel: true` (Nerve's Skip) | the same call with `answer: ""`, which Hermes takes as "skipped" |
| event `question.resolved` | sent when the question is answered or skipped, when Hermes settles it without an answer (`clarify.settled`), and when its run ends |

Shapes follow `@openclaw/gateway-protocol` 2026.12.2 (QuestionRecord, QuestionListResult, QuestionResolveParams, QuestionResolveResult, QuestionResolvedEvent). Question events go only to connections with the `operator.questions` or `operator.admin` scope, as OpenClaw sends them; Nerve connects with `operator.admin`.

### How a Hermes prompt looks in Nerve

Hermes asks one question per prompt. A clarify call with several questions asks them one after the other, and Nerve shows each as its own question when it comes.

Hermes decorates a prompt for chat apps. The sidecar undoes that:

- Hermes appends a line such as `Reply "skip" to skip this question.` to the question, in the language Hermes is set to. The sidecar removes that line in each of the 17 languages Hermes v1.0.0 ships; Nerve's form has its own Skip button.
- Hermes adds ` (Recommended)` to the first of two or more choices. The option keeps that ending, which is OpenClaw's own convention: Nerve shows it as a "Recommended" badge next to the choice.
- Each option's value is `clarify-choice:<n>`, its place among the choices. Nerve answers with a picked option's value, and the sidecar sends Hermes that choice without the label, as the model wrote it. Text typed into "Other" goes to Hermes as typed, even when it reads like an option.
- Text going to Nerve has the Hermes key and the sidecar token taken out. Two choices that then read alike get ` (2)`, ` (3)` added, as Hermes does for choices that redact alike, so each option stays distinct and answers with its own choice.
- A free-form question (`choices: []`) has no options; Nerve shows a text box.
- `multi_select: true` becomes `multiSelect: true`.
- Hermes has no short header for a question. The header is empty, and Nerve labels it "Question 1" where it needs a label.

### Answers

| What the operator does in Nerve | What Hermes gets as `answer` | What the clarify tool reports to the model |
|---|---|---|
| Picks a choice | the choice, without ` (Recommended)` | `answered`, that choice |
| Types text that reads like a choice into "Other" | the text as Nerve sends it (trimmed, see below) | `answered`, the text as Hermes normalizes it: without a trailing ` (Recommended)` (`tools/clarify_tool.py:28-47`), and as the choice itself when it is a choice as Hermes showed it (`tools/clarify_tool.py:95-108`) |
| Picks several choices (multi-select) | a JSON array of the choices, such as `["staging","preview"]` | `answered`, the list |
| Types an answer (free-form question, or "Other" on a choice question) | the text as Nerve sends it: without leading and trailing spaces, which Nerve trims (`src/features/questions/questionModel.ts` `answersForQuestion`); the sidecar passes it on unchanged | `answered`, the text (normalized as in the row above; Hermes trims it too, `tools/clarify_tool.py:28-33`) |
| Picks choices and types text on a multi-select question | a JSON array holding both | `answered`, the list |
| Skips | `""` | `skipped` |

`question.resolve` refuses an empty answer (skip instead), more than one answer to a single-choice question, and an answer longer than 16,384 characters.

Hermes gets the answer as given. Its copy in the `question.resolve` result and the `question.resolved` event has the Hermes key and the sidecar token taken out, as all text going to a client does.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_QUESTIONS` | `auto` | `auto`: questions are on when Hermes offers the clarify tool to API runs (see below). `on` and `off` decide without asking Hermes. |
| `HERMES_SIDECAR_QUESTIONS_TIMEOUT_S` | `90` | How long Hermes waits for an answer, in seconds: set it to Hermes' `agent.clarify_timeout`. `0` means Hermes waits without limit (the question then shows a 24-hour limit in Nerve). Nerve shows the time left from it. |

### What Hermes needs

Hermes leaves the clarify tool out of its API platform by default, so a Hermes run started through the API never asks anything: the model looks for the tool, does not find it, and goes on. To let Hermes ask, add the clarify toolset to the API platform in Hermes' `config.yaml`:

```yaml
platform_toolsets:
  api_server: [hermes-api-server, clarify]
```

Hermes reads `config.yaml` when it starts each API run (`gateway/platforms/api_server.py:2214-2215`), so Hermes itself picks the change up. Restart the sidecar afterwards: it decides whether questions are on when it starts.

How `auto` decides: at startup the sidecar reads `GET /v1/toolsets`, which reports the API platform's toolsets from the same config each run uses.

- A toolset with the `clarify` tool is enabled: questions are on, and `question.*` is advertised.
- Toolsets hold `clarify` but none is enabled (Hermes' default): questions are off, and the sidecar logs the config line above. `question.*` is not advertised, so Nerve leaves its question code idle.
- The toolsets cannot be read (Hermes is down at startup, slow, or answers something else), or no toolset names `clarify`: questions are on.

The two ways to be wrong are not equally bad. A wrong "on" costs nothing: `question.list` answers an empty list. A wrong "off" hides a question the run is waiting on, and the run gives up on it after the clarify timeout. So when the sidecar cannot tell, it turns questions on.

Hermes' own capabilities document (`GET /v1/capabilities`) says nothing about clarify either way, so it is not used.

Nerve's clarify timeout countdown comes from `HERMES_SIDECAR_QUESTIONS_TIMEOUT_S`, because Hermes does not send its timeout to API clients. If Hermes still waits after that time (its own timeout is longer, or it has none), the sidecar gives the question a new time limit half a second after the old one passed. It sends that as `question.requested` again, with the same id and a later `expiresAtMs`, before Nerve would end it (Nerve ends a question 2 s after its `expiresAtMs`). Nerve takes this as the same question and keeps what was typed into it. The countdown then restarts from the setting.

## Behaviour

| Case | Behaviour |
|---|---|
| A question in a run the sidecar started | Sent as `question.requested` to every tab that may answer questions when it is asked, with the run's session key, so Nerve shows it in that session's form; sent again with the same id and a later `expiresAtMs` each time its time limit is renewed (see above). `question.list` lists it until its outcome is sent, including while Hermes has settled it and the sidecar works out how; answering it then is refused, or told the outcome. |
| Hermes is slow to reply to an answer | `question.resolve` answers within 10 s of its start, `UNAVAILABLE` (retryable) with the outcome to follow, well inside the 30 s Nerve gives a request. The answer's request to Hermes goes on and owns the question until Hermes replies: another answer meanwhile gets "this question is already being answered", and Hermes' reply then ends the question for every tab as `question.resolved`. |
| Two tabs answer at once | The first answer is sent to Hermes; a second one while it is on its way gets `INVALID_REQUEST` "this question is already being answered". This holds even when the run ends before Hermes replies to the first answer: that reply says how the question ended. After the first lands, the question is gone and any later answer gets `NOT_FOUND` "this question is no longer pending". Hermes itself refuses a second answer too. |
| Nobody answers | Hermes settles the prompt after its clarify timeout (90 s by default) and the turn goes on without an answer. The question ends as `expired`. |
| The operator stops the run while a question waits | Hermes settles the prompt and the run ends cancelled. The question ends as `cancelled`. |
| The run ends some other way (failed, or its stream was lost and polled to its end) | The question ends as `expired`. |
| Hermes says the prompt is no longer pending (409 `approval_not_pending` or `stale_generation`, or 404) | `question.resolve` answers `NOT_FOUND` "this question is no longer pending", and every tab is told the question `expired` (`cancelled` if the run was stopped meanwhile). |
| Hermes answers an answer with an error (429, 5xx) | Hermes did not take it. `question.resolve` answers `UNAVAILABLE` (retryable) and the question stays answerable. |
| Hermes does not reply to an answer (network error, timeout, Hermes frozen) | Hermes may or may not have taken it. `question.resolve` answers `UNAVAILABLE` (retryable) and the question stays answerable. When Hermes then settles the prompt, its settle event cannot say why (it looks the same for an answered and a timed-out prompt), so the sidecar reads what Hermes took from the clarify tool's result in the session's transcript (`GET /api/sessions/{id}/messages`). Hermes writes it when the whole clarify call ends, after its last question, and it says per question `answered` with the answer, `skipped`, or `unanswered`. The question stays listed until then, and ends as `answered` (with what Hermes recorded), `cancelled` for a skip, and otherwise `expired` (`cancelled` after a stop): when nothing says what Hermes took, the answer is not reported as given. Hermes asking the next question of the call is not taken as proof: it shows that some answer or skip counted, not which one. A question found after a restart is tied to its own clarify call while Hermes still waits on it: the open clarify call in the transcript that asks this question (a read that Hermes moves on during is not kept, and is tried again while the question still waits), so a later call's result is never read for it. A question whose text Hermes redacted (a credential in it) matches no call, and a lost answer to it ends as `expired`. The sidecar waits for the call to end at most 10 minutes; a later question of the call left open longer ends this one as `expired` even if Hermes took its answer. A retry while that read goes on, or one Hermes refuses because the prompt is no longer pending, is answered with what Hermes took, or, while the call still goes on, `UNAVAILABLE` with the outcome to follow as `question.resolved`. |
| The sidecar restarts while a question waits | The run is resumed and Hermes replays its events. The sidecar checks each such run's `pending_controls`, which is what Hermes still waits on, and lists and announces those questions again under the same id. A question the replay rebuilt is not listed until that check says Hermes still waits on it, so a question answered before the restart does not come back, even when the replay has not yet reached its settle. If Hermes' 1000-event replay no longer holds the question, `pending_controls` still does. Up to 8 runs are checked at once; the others wait their turn. |
| Hermes cannot be reached when the sidecar restarts | The questions rebuilt from the replay are shown. A run's check that Hermes could not answer is tried again after 1, 2, 3 and 4 seconds. |
| A question comes while no tab is open | It is listed when a tab connects. Nerve lists on connect, on reconnect, and on a session switch. |

## Left out

- **Questions from runs the sidecar did not start.** The sidecar watches the event streams of its own runs. A clarify question in a turn started in Hermes' own apps, its CLI, or another API client does not reach Nerve. Hermes has no HTTP feed of other runs' prompts.
- **Several questions in one form.** Hermes sends a clarify call's questions one at a time, and stops at the first one nobody answers, so Nerve shows them one after the other, not together.
- **What OpenClaw's `ask_user` carries and Hermes' clarify does not:** short headers, option descriptions, default answers, `allowEmpty`, `answerFormat: "lines"`, secret answers and secret stores, links, previews and thumbnails. None of these come from Hermes, so Nerve never shows them for a Hermes question.
- **What Hermes carries and the record does not:** the clarify tool's own result (its `outcome` and per-question `status`, such as `timed_out`) stays in Hermes' transcript, where Nerve's chat shows it as the tool's result.
- **Who answered.** `resolvedBy` and `resolutionId` are not sent to Hermes, which has no place for them, and not echoed.
- **Questions from Hermes' session chat endpoint** (`/api/sessions/{id}/chat/stream`): the sidecar runs turns through `/v1/runs` only.
- **Question summaries after a page reload.** Nerve keeps the summary lines of ended questions in the page's memory and builds them from the question events it saw; `question.list` holds only pending questions, as OpenClaw's does. After a reload the summaries are gone, with an OpenClaw gateway as with the sidecar. The chat still shows the clarify tool's call and result, which hold the question and the answer.
- **Typed text that is an option's value.** Nerve sends picked options and "Other" text in one list of strings (`src/features/questions/questionModel.ts` `answersForQuestion`), as OpenClaw's protocol has it, so text typed as exactly `clarify-choice:<n>` is taken as that option. Telling them apart needs a change to Nerve and the protocol.
- **A message typed into the chat box while two questions of one clarify call show.** A question Hermes settled stays in the list until the sidecar knows how it ended, which can be when the whole clarify call ends. Nerve puts a message typed into the chat box into the oldest question it shows (`src/features/questions/useQuestions.ts` `routeComposerMessage`), which can be that settled one; submitting it there is refused. The question can still be picked by hand. Nerve has no way to show a question that waits for its outcome but takes no answer; that needs a change to Nerve and the protocol.
- **A tab that misses a renewal.** A tab that is away when a question's time limit is renewed, and stays away until 2 s past the old limit, ends the question on its own. Back online, the list gives it the renewed question, but Nerve does not take back a question it ended (`src/features/questions/questionModel.ts` `applyRequested`), so that tab can answer it only after a reload. Other tabs, and Hermes, are not affected. The fix is in Nerve: let a listed pending question replace one the tab ended on its own.
- **Questions while the group is off.** With questions off, a clarify prompt that does come (because Hermes' config changed after the sidecar started) waits unseen until Hermes' timeout. Restart the sidecar after changing `platform_toolsets`.
