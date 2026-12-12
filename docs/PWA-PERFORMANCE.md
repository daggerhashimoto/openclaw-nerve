# Installed app measurements

On 12 December 2026, the production VPS served Nerve 1.7.0 at revision
`35e6202f`. These are observations of that build over one SSH connection.
They establish a baseline for comparing a future release. Network conditions,
service-worker installation and the browser profile all affect the numbers.

| Production observation | Result |
| --- | --- |
| Cold sign-in in a fresh Chrome profile | First content at 1,476 ms, 369,872 bytes for 17 same-origin subresources |
| Same page reloaded after worker activation | First content at 192 ms, 58,062 bytes for 17 same-origin subresources |
| Four UI sounds | 57,706 bytes in both visits, including the warm one |
| Worker cache immediately after installation | 99 entries, 3,923,811 decoded bytes, including 3,211,285 bytes of JavaScript |
| First signed-in editor open in a fresh tab with a warm worker | 347 ms from the Edit click to CodeMirror appearing in the document |
| Editor delivery | Editor scripts arrived 2 ms after the click. All eight script resources reported zero transfer. Language modules arrived around 306 ms after the click. |

Page resource totals exclude navigation, cross-origin traffic and worker
installation. Cache sizes are decoded file sizes. The signed-in measurement
used a separate authenticated browser profile on the same connection. I opened
an existing Markdown preview and switched to Edit without writing the file.
The chat had no inline chart. The usage panel loads a different component.

| Potentially deferrable file | Decoded bytes | Separate gzip response body |
| --- | ---: | ---: |
| Charts vendor | 361,347 | 107,634 |
| Editor vendor | 319,766 | 103,788 |
| Lightweight charts | 164,662 | 52,740 |

Keep the current precache for these three files. Their combined gzip bodies
are 264,162 bytes. Removing them would move a network dependency onto the
first use and could leave an open tab requesting a hash that a later release
has removed. The measurements do not establish a startup benefit. Moving
sound loading behind sign-in addresses a transfer seen on both visits.

## Cold Markdown editor on 12 December 2026

I opened the same existing Markdown file on the production VPS in three fresh,
authenticated Chrome contexts per build. In each run I double-clicked the file,
waited for the document controls, paused 500 ms, selected Edit and closed the
file unchanged. A DOM observer recorded when the CodeMirror editor appeared.

| Time to editor | Before `4aa12a54` | After `d1cb316a` |
| --- | ---: | ---: |
| From Edit, all three runs (ms) | 3,234 / 4,155 / 2,304 | 321 / 35 / 1,189 |
| From Edit, median (ms) | 3,234 | 321 |
| From opening the file, median (ms) | 3,784 | 931 |

The selected Markdown preview now starts loading the editor core. On the new
build those requests began 564–612 ms before Edit. This can fetch about 108 KB
of compressed JavaScript even if the reader stays in preview. The editor mounts
as soon as the document and core are ready. Syntax support attaches to the
existing editor when its separate download finishes.

These observations include variable network and host load. The small sample
measures when the editor appears, excluding the wait for complete highlighting.
The warm-worker observation above used a different cache state.

## Repeat after a production rollout

1. On the same VPS connection, record the deployed commit and use an isolated browser profile. Record first content, worker activation, page resource transfers and the worker cache separately. Repeat once with the worker controlling the page. Check for zero signed-out sound requests.
2. In an authenticated tab open the first editor and, when an existing chat contains a chart, measure the first chart. Record the action, script completion, first usable view and transfer size. Do not send a message or save a file for this check.
3. Repeat over several cold and warm visits before changing the policy. Compare the median startup time and first-use time. Check the offline retry path with a deep link and a query string. At the next normal upgrade, keep a second tab open and confirm it can recover a missing chunk after the first tab accepts Reload.
4. Defer a file only if measured startup and transfer both improve, first use remains acceptable and the offline and upgrade checks still pass.
