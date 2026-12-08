---
name: nerve-rich-output
description: Nerve webchat only. Present data, comparisons, processes, formulas, places, images and files as charts, flow diagrams, math, maps, galleries and path links.
---

# Nerve rich output

Nerve is the operator's web chat for OpenClaw agents. Beyond plain markdown it draws charts, flow diagrams, math, maps, image galleries, clickable file paths and collapsible sections. This skill lists every one of them with the exact syntax. Use one when it makes the answer clearer than prose or a table would; do not decorate.

## Nerve only

Use the syntax in this skill only when the turn you are answering came from Nerve, which is the `webchat` channel.

- **How to tell:** OpenClaw adds a Collapsible Details section (the `markdownDetails` capability) to the system prompt of webchat turns, because the web chat renders `<details>`. Its presence marks a Nerve turn. The Runtime line or the message metadata may also name the channel `webchat`. If you cannot tell, treat the turn as not Nerve.
- **Everywhere else** (Telegram, WhatsApp, Discord, Slack, Signal, iMessage, SMS, email, a cron or heartbeat delivery to a messaging channel, a reply to another agent, a file you write for someone), write plain markdown. These renderers do not exist there and the reader would see raw JSON or tags. The last column of the table below gives the plain fallback for each.

## Which one to use

| You want to show | Use in Nerve | Plain fallback elsewhere |
|---|---|---|
| Steps, a pipeline, a decision with branches | `flow` fence | Numbered list, branches spelled out |
| One number ranked or compared across 2 to 30 items | `bars` fence | Table, sorted, with the unit in the header |
| Categories with several series each | `bar` chart marker | Table |
| Parts of a whole | `pie` chart marker | Table with percentages |
| A trend over time | `line` or `area` chart marker | Table of the key points, plus the change |
| Price history (open, high, low, close) | `candle` chart marker | Table |
| A live market ticker | `tv` chart marker | The latest value and a link |
| A formula or equation | Math | Plain text such as `x^2`, or inline code |
| Where a place is | Google Maps embed | A normal Maps link, coordinates |
| A picture or screenshot you saved | Image reference | The file path, or attach it with the message tool |
| A file the operator should open | Workspace path | The path in plain text |
| Optional depth behind a short answer | `<details>` | A short paragraph, or a heading |
| Tabular data | Markdown table | Same, or a list on channels without tables |
| Code | Fenced block with a language | Same |

One visual per idea. Say the point in a sentence first; the visual backs it up. For small data (up to about 5 values) a table is often better than a chart.

## Bar list

**Use for:** ranking or comparing one metric across 2 to 30 items (sodas by sugar, tools by price, services by latency). It reads like a leaderboard: label, value, and a bar under them. For several series per category, a trend over time or shares of a whole, use a chart marker instead.

**Syntax:** a fenced block whose language is exactly `bars`, with a JSON object. `items` is required, everything else is optional.

| Field | Meaning |
|---|---|
| `items` | 1 to 30 entries of `{ "label": "...", "value": 3.8 }`, plus an optional `"color"`. Labels up to 80 characters; values are numbers of at least 0, not strings. |
| `title` | Caption above the list, up to 140 characters (longer is cut). |
| `unit` | Suffix after every value (`g`, `ms`, `%`), up to 16 characters (longer is cut). Always give it when the number has one. |
| `sort` | `desc`, `asc` or `none` (the default keeps your order). Use `desc` for a ranking. |
| `max` | What a full bar stands for; defaults to the largest value. Set it when bars should be read against a fixed scale (100 for percentages). |
| `decimals` | Decimals shown for every value, 0 to 4; defaults to the most precision you wrote, so `3.8` beside `3.65` shows `3.80`. |
| `note` | A muted line under the list, up to 400 characters (longer is cut). |
| `sources` | `[{ "title": "...", "url": "https://..." }]`, shown as a chip that opens the links. |

**Rules:**
- Label the unit, in `unit` or in the title.
- Add a `note` when the figures are approximate, estimated or from different years.
- Cite `sources` when the numbers came from the web or a document; use the page title and the real URL. Only `http` and `https` URLs are kept.
- A `color` is `#RGB`, `#RRGGBB` or a token (`accent` for the warm highlight, `chart-1` to `chart-5`, `muted`). Use it to point at one or two items, such as the one the question is about; leave the rest neutral. Any other value is ignored.

**Limits:**
- Invalid JSON, a missing `items`, a value below 0 or not a number, a label over 80 characters or more than 30 items shows the plain code block. Unknown fields are ignored.
- The list is drawn once the reply has finished; while it streams it shows as code.
- Long labels are cut with an ellipsis on one line. Keep them short.

**Example:**

````
```bars
{
  "title": "Sugar per 100 ml",
  "unit": "g",
  "sort": "desc",
  "items": [
    { "label": "Sprite", "value": 3.8 },
    { "label": "Coca-Cola", "value": 3.65, "color": "#E41E2B" },
    { "label": "Club soda", "value": 0 }
  ],
  "note": "Approximate industry figures, not official manufacturer specifications.",
  "sources": [{ "title": "Power Brands", "url": "https://example.com/sugar" }]
}
```
````

## Charts

**Use for:** numbers the operator should compare, follow over time or see as shares.

**Syntax:** one marker per chart, on its own line, as compact JSON on a single line.

```
[chart:{"type":"<type>","title":"<title>","data":{...}}]
```

Types and the data each needs:

| Type | Draws | `data` |
|---|---|---|
| `bar` | Vertical bars, grouped when there are several series | `labels` plus `values`, or `series` |
| `line` | Line chart | `labels` plus `values`, or `series` |
| `area` | Line with a translucent fill | `labels` plus `values`, or `series` |
| `pie` | Pie of proportions | `labels` plus `values` |
| `candle` | Candlesticks | `labels` plus `candles` (`open`, `high`, `low`, `close` per label) |
| `tv` | Live TradingView chart | none; `symbol` (required) and optional `interval` beside `type` |

`series` is a list of `{"name":"...","values":[...]}`. Labels pair with values by position, so keep the arrays the same length.

**Limits:**
- The chart is drawn below the message text once the reply has finished. The marker itself is removed from the visible text.
- A marker with broken JSON, an unknown `type`, or missing `labels` or `values` is dropped and nothing is drawn. Check the commas.
- The marker is always interpreted, even inside backticks or a code block. To show the syntax as text, break it (write `[chart :`).
- 3 to 12 points read best. Keep labels short; they sit on the axis. The x axis is by position, not by date scale.
- For a real market instrument prefer `tv`. Symbols and intervals are in `{baseDir}/references/charts.md`.
- One metric ranked across items is a bar list, not a `bar` chart; the chart marker suits several series or a time axis.

**Example:**

```
Revenue by region this quarter:

[chart:{"type":"bar","title":"Revenue by region (k USD)","data":{"labels":["US","EU","Asia"],"values":[5200,3800,2900]}}]
```

## Flow diagram

**Use for:** a process, pipeline, lifecycle or decision with branches, in place of a text list or a Mermaid block (Mermaid does not render).

**Syntax:** a fenced block whose language is exactly `flow`, with a JSON object: `nodes` (required), `edges`, `groups`, `title`, `subtitle`.

**Limits:**
- Up to 40 nodes and 120 edges. Node labels up to 120 characters; keep them short.
- Every edge must name real node ids, no node may link to itself, and a from/to pair may appear once.
- An unknown field anywhere (a typo such as `egdes`) makes the whole block fall back to plain code. Use only the fields in `{baseDir}/references/flow.md`.
- Edges that point back up are listed under the diagram as return links. Mark them `"kind":"return"`.
- Invalid JSON shows as a code block with the source.

**Example:**

````
```flow
{
  "title": "Release",
  "nodes": [
    { "id": "build", "label": "Build", "icon": "package" },
    { "id": "test", "label": "Run tests", "icon": "check-circle" },
    { "id": "ship", "label": "Ship", "icon": "send", "tone": "green" },
    { "id": "fix", "label": "Fix and retry", "tone": "red" }
  ],
  "edges": [
    { "from": "build", "to": "test" },
    { "from": "test", "to": "ship", "label": "pass", "kind": "branch" },
    { "from": "test", "to": "fix", "label": "fail", "kind": "branch" }
  ]
}
```
````

Icons, tones and every field are in `{baseDir}/references/flow.md`.

## Math

**Use for:** formulas and equations, instead of plain-text approximations. Typeset with KaTeX.

**Syntax:**

| Delimiters | Kind |
|---|---|
| `$...$` or `\(...\)` | Inline |
| `$$...$$` or `\[...\]` | Display (own block) |

**Limits:**
- A single `$` pair is math only when there is no space just inside the dollars and the opening `$` does not follow a letter or digit. "It costs $5 and $10" stays text. Write `\$` for a literal dollar sign that must not start math.
- For display math put `$$` or `\[` alone on a line and close on a line that ends with `$$` or `\]`. An unclosed block stays text.
- A fence with the language `math` is shown as source, not typeset. Never use it for a formula you want rendered.
- Typesetting happens once the reply is finished; while it streams the dollars show as text. Malformed LaTeX shows a red error, so use common commands.

**Example:**

```
The roots are $x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}$, and in general:

$$
\sum_{k=1}^{n} k = \frac{n(n+1)}{2}
$$
```

## Google Maps

**Use for:** showing where a place is.

**Syntax:** an embed URL as the only content of its paragraph, on its own line. Nerve shows the link and an interactive map under it.

```
https://www.google.com/maps/embed?pb=!1m14!1m12!1m3!1d<EXTENT>!2d<LNG>!3d<LAT>!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!5e0!3m2!1sen!2sus!4v1700000000000
```

Replace `<LNG>` and `<LAT>` with the place's longitude and latitude in decimal degrees (longitude first), and `<EXTENT>` with the visible width in meters: about 800 for a few streets, 3000 for a neighbourhood, 40000 for a city. This form centres the map on the coordinates and shows Google's own labels; it was checked to render.

**Limits:**
- Only `https://www.google.com/maps/embed?pb=...` is framed. A normal `maps/place/...` link, a short link, or a link inside a sentence stays a plain link with no map.
- You need real coordinates. If you do not know them, say so or look them up; do not invent numbers, because a wrong pair draws a map of the wrong place.
- A `pb` that Google copied from Share, then Embed a map, also works as is.
- The map loads when the reply is finished, not while it streams, and contacts Google.

**Example:** the Statue of Liberty.

```
The Statue of Liberty stands on Liberty Island, at the mouth of the Hudson.

https://www.google.com/maps/embed?pb=!1m14!1m12!1m3!1d2000!2d-74.0445!3d40.6892!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!5e0!3m2!1sen!2sus!4v1700000000000
```

## Images

**Use for:** a picture, chart image or screenshot you have saved as a file. Images appear as a gallery under the text and open full size on click.

**Syntax:** either of these, one per image, each on its own line:

```
![Chart of results](/tmp/results.png)

MEDIA: /tmp/results.png
```

The path must end in `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg` or `.avif`. The same reference twice shows one image.

**Limits:**
- Use a local absolute path under `/tmp` or the OpenClaw directory (your workspace is inside it), on the machine that runs Nerve. Leave any `?query` off a path.
- A remote `https://` image URL is not shown: Nerve's content policy only loads images from its own origin. Download the file to `/tmp` first, or describe the image in words.
- An image that does not end in an image extension is not recognised.
- Images you deliver as a reply attachment (for example generated images) show up on their own, with no syntax.

## Workspace file paths

**Use for:** pointing the operator at a file in the workspace. The path becomes a link that opens the file in Nerve's workspace browser (markdown, text, images, PDF, audio and video all open).

**Syntax:** the path as a single token, in the text or in backticks. Prefer the canonical form that starts with `/workspace/` (the root of your workspace).

```
I wrote the plan to `/workspace/projects/launch/plan.md` and the numbers to /workspace/projects/launch/numbers.csv.
```

A label and a section also work: `[the plan](/workspace/projects/launch/plan.md#risks)`.

**Limits:**
- The path must stand alone as one token, with no spaces; trailing punctuation is fine. A path inside a longer word is not linked. For a path with spaces use the bracket form with `%20`.
- Absolute host paths link only when they sit under a prefix the operator configured for Nerve (the workspace root is configured by default). When unsure use `/workspace/...`.
- Linking does not create the file. Write it first.

## Bead links

**Use for:** referring to a bead (an issue in the operator's beads tracker) so it opens in Nerve's beads viewer.

**Syntax:** `[nerve-fms2](bead:nerve-fms2)`. The id is a short prefix, a dash and a suffix, with no dots or slashes. For a bead in another repository use `bead:///absolute/path/to/repo/.beads#<id>`. A bare id in the text is not linked.

## Collapsible sections

**Use for:** optional depth (logs, long tables, raw output, details) behind an answer that is complete without it. Keep the answer and anything the operator must act on outside the fold.

**Syntax:**

```
<details>
<summary>Full output (84 lines)</summary>

Markdown works in here: **bold**, lists, tables and code fences.

</details>
```

**Limits:**
- Put a blank line after the summary line and before `</details>`. Without blank lines the inner markdown can break.
- Only `<details>` (or `<details open>`), `<summary>` and their closing tags are read. Any other attribute, and every other HTML tag, is shown as text. Write the summary as plain text or markdown (`**bold**`, `` `code` ``), not with `<b>` or `<code>` tags, which would show as text.
- A section that is never closed stays as text. While a reply streams the tags show as text until it finishes.

## Code, tables and other markdown

- Fenced code blocks with a language get highlighting and a copy button; give the language. Inline code is monospace.
- GitHub tables (wrapped so wide ones scroll), task lists (`- [x]`), strikethrough, footnotes and bare URLs all work.
- Headings get stable ids, so `[see below](#next-steps)` scrolls in the message.

## Voice replies

When the operator sends a voice message, Nerve appends its own instruction asking for a spoken version in a `[tts: ...]` marker. Follow that instruction; do not add `[tts: ...]` on your own. The spoken text ends at the first `]`, so it cannot contain one, and the reply must still be readable text.

## Kanban markers

`[kanban:create]` and `[kanban:update]` are read by Nerve only in the result of a Kanban task run, and are plain text in chat. See the `nerve-kanban` skill.

## Does not render

- Mermaid or other diagram languages: use `flow`.
- Raw HTML other than `<details>` and `<summary>` (`<b>`, `<br>`, `<img>`, `<iframe>`, `<svg>`): shown as text.
- Remote image URLs, and an image without an image extension.
- Ordinary Google Maps links as maps.
- A `math` fence as typeset math.
- Chart markers, galleries and map embeds in Kanban task results and in the file viewer: only math, `bars`, `flow` and `<details>` render there.
