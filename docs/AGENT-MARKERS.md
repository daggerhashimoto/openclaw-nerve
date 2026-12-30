# Agent markers and rich output

Nerve renders more than plain markdown in agent replies: charts, flow diagrams, math, maps, image galleries, clickable file paths, collapsible sections and a few markers. This page is the index of all of them and of how they are implemented.

The agent-facing reference, with the syntax, limits and a copy-paste example for each, is the **`nerve-rich-output` skill** (`skills/nerve-rich-output/`). The installer puts it, with the other bundled skills, into OpenClaw's shared skills directory so every agent has it (see [How agents learn about them](#how-agents-learn-about-them)). Keep agent-facing syntax in the skill and implementation details here, so the two do not drift.

| Renderer | Written as | Parsed by | Applies to | Details |
|----------|------------|-----------|------------|---------|
| Chart markers | `[chart:{...}]` | Browser | Chat replies | [Chart markers](#chart-markers) |
| Flow diagrams | A ` ```flow ` fence with JSON | Markdown renderer | Anywhere markdown renders | [Flow diagrams](#flow-diagrams) |
| Bar lists | A ` ```bars ` fence with JSON | Markdown renderer | Anywhere markdown renders | [Bar lists](#bar-lists) |
| Math | `$...$`, `$$...$$`, `\(...\)`, `\[...\]` | Markdown renderer | Anywhere markdown renders | [Math](#math) |
| Google Maps | A standalone `https://www.google.com/maps/embed?pb=...` link | Markdown renderer | Chat messages | [Google Maps embeds](#google-maps-embeds) |
| Images | `![alt](path)`, `MEDIA: path`, a bare image URL, gateway attachments | Browser | Assistant chat messages | [Images](#images) |
| Workspace path links | `/workspace/<path>`, configured prefixes and aliases | Markdown renderer | Chat and documents | [Links](#workspace-path-links-and-bead-links) |
| Bead links | `[id](bead:<id>)` | Markdown renderer | Chat and documents | [Links](#workspace-path-links-and-bead-links) |
| Collapsible sections | `<details><summary>...</summary>...</details>` | Markdown renderer | Anywhere markdown renders | [Collapsible sections](#collapsible-sections) |
| Code, tables and GFM | Fenced code, tables, task lists, strikethrough, footnotes, autolinks | Markdown renderer | Anywhere markdown renders | [Code, tables and GFM](#code-tables-and-gfm) |
| Voice replies | `[tts:...]` | Browser | Chat replies | [TTS markers](#tts-markers) |
| Kanban markers | `[kanban:create]` / `[kanban:update]` | Server | Results of kanban task runs only | [Kanban markers](#kanban-markers) |

"Anywhere markdown renders" means chat, a task's page on the board, the bead viewer and markdown documents in the file browser. Chart markers, image galleries and map embeds belong to chat only. All of this is for the web chat (the `webchat` channel). On Telegram, WhatsApp and other channels an agent has to write plain markdown, which the skill says.

Not rendered: Mermaid and other diagram languages, raw HTML other than the two disclosure tags, remote image URLs (Nerve's content security policy loads images only from its own origin), and ordinary Google Maps links as maps.

Only the TTS, chart and Kanban renderers are markers that Nerve strips from the text. The others are ordinary markdown, text or links that Nerve renders specially, and they are listed because an agent has to use the right syntax to get them.

### How agents learn about them

Nerve injects nothing into the prompt except the voice hint for `[tts:...]`, so an agent only uses a renderer it has been taught. Two things teach it:

1. **The `nerve-rich-output` skill.** `install.sh`, `npm run setup`, `npm run skills:install` and `npm run update` put it into `<OpenClaw state dir>/skills`, which every agent reads, together with `nerve-kanban`, `nerve-notes`, `nerve-workboard` and `nerve-questions`. The last one teaches no renderer but the question dock: its description alone, which is in every prompt, tells an agent in Nerve to put a choice to the user with `ask_user` rather than as a list in prose, and its body has the limits and the `(Recommended)` label the dock shows as a badge. Its description lists the cases (data, comparisons, processes, formulas, places, images, files), so an agent loads it when it presents one.
2. **An always-on pointer, optional.** `skills/nerve-rich-output/agent-guidance/nerve-rendering.md` is a short file (18 lines, about 500 tokens) that says what renders in Nerve and points to the skill, with the webchat-only rule first. It also tells the agent to put a choice to the user with OpenClaw's `ask_user` tool, which Nerve shows as a form in the message box, instead of listing the options in prose. OpenClaw's Agent Guidance plugin adds it to the prompt of the agents you list. It is off by default; to turn it on, copy the file to a directory outside every agent workspace and add the plugin entry (add `agent-guidance` to `plugins.allow` too if you use that list), then `openclaw plugins reload agent-guidance`:

```json
{
  "plugins": {
    "entries": {
      "agent-guidance": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true, "allowPromptModification": true },
        "config": {
          "directory": "/home/you/.openclaw/agent-guidance",
          "agents": ["main"],
          "append": ["nerve-rendering.md"]
        }
      }
    }
  }
}
```

Without the pointer agents still find the skill from its description, but a model that does not think of a chart or diagram will not look for one.

To add a renderer: implement it, add a row to the skill's "Which one to use" table and a section with the same subheadings as the others (use for, syntax, limits, example), add it to the table above, and give it a section here.

---

## TTS markers

Makes the agent's response play back as audio.

### Format

```
[tts: Text to be spoken aloud]
```

The marker ends at the first `]`, so the spoken text cannot contain a `]`.

### How it works

1. The user sends a voice message. The client sends the transcript prefixed with `[voice] `.
2. When the outgoing text starts with `[voice] `, Nerve appends a system hint to the message it sends to the gateway. The hint tells the agent to include its full text reply plus a `[tts: ...]` marker at the end, and never to send only a marker. The chat bubble and loaded history hide both the prefix and the hint.
3. The agent replies with readable text and a `[tts:...]` marker.
4. Nerve strips all `[tts:...]` markers from the visible text, including an unfinished marker while the reply streams and markers loaded from history. A live final or a directly committed assistant message starts playback.
5. The browser splits long speech into sentence-aware chunks of at most 800 characters. It requests each clip from `POST /api/tts`, preloads the next, and plays them in order. The endpoint's 5,000-character limit applies to each request, not to the whole reply.
6. Fallback: if the reply to a voice message has no marker, Nerve tries to speak the cleaned reply instead. It removes code, links, images and markdown formatting and requires some letters to remain. Treat this as a safety net only and always include the marker.

### Example

Agent response:
```
The weather in Istanbul is 22°C and sunny.

[tts: The weather in Istanbul is 22 degrees and sunny.]
```

Nerve displays: "The weather in Istanbul is 22°C and sunny."
Nerve speaks: "The weather in Istanbul is 22 degrees and sunny."

### Rules for agents

- Place `[tts:...]` at the end of the response.
- The spoken text can differ from the written text (for example, expand abbreviations or simplify formatting).
- Only the first `[tts:...]` marker is spoken. All markers are stripped from the display.
- Long spoken text is supported; Nerve chunks it before making TTS requests.
- Never send only a TTS marker. The response must be readable as text too.
- Nerve asks for a marker only after a voice message, but a marker in any live reply is spoken. Playback needs the "Sounds and spoken replies" setting turned on (Settings, Audio). Loading history strips markers and never plays them.

### Implementation

- **Voice prefix**: `src/features/chat/InputBar.tsx` sends the finished transcription with `onSend('[voice] ' + text)`.
- **Hint injection**: `src/features/chat/operations/sendMessage.ts`, `applyVoiceTTSHint()`, called from `sendChatMessage()`.
- **Extraction**: `src/features/tts/useTTS.ts`, `extractTTSMarkers()`, called while streaming and on final replies from `src/features/chat/operations/streamEventHandler.ts` and when loading history from `src/features/chat/operations/loadHistory.ts`.
- **Playback and fallback**: `src/hooks/useChatTTS.ts` (`handleFinalTTS()`, `handleCommittedTTS()`, `buildVoiceFallbackText()`), wired up in `src/contexts/ChatContext.tsx`. `speak()` in `useTTS.ts` chunks, preloads, and plays the audio.

---

## Chart markers

Embeds interactive charts inline in the conversation.

### Format

```
[chart:{"type":"<type>","title":"<title>","data":{...}}]
```

The marker must start with `[chart:{` and contain valid JSON that ends with `}]`. The parser uses bracket-balanced scanning (not a regex), so nested JSON works and brackets inside strings are ignored.

### Chart types

| Type | Renderer | Data required | Use case |
|------|----------|---------------|----------|
| `tv` | TradingView widget | `symbol` (non-empty string), no `data`; optional `interval` | Live financial tickers: stocks, crypto, forex, commodities |
| `line` | Lightweight Charts | `data.labels` plus `data.values`, or `data.series` | Custom series |
| `area` | Lightweight Charts | `data.labels` plus `data.values`, or `data.series` | Custom series with a translucent fill |
| `candle` | Lightweight Charts | `data.labels` plus `data.candles` (`open`, `high`, `low`, `close` per label) | Custom candlestick data |
| `bar` | `BarFigure` (plain DOM) | `data.labels` plus `data.values`, or `data.series` for grouped bars | Category comparisons |
| `pie` | Recharts | `data.labels` plus `data.values` | Proportions |

`series` is an array of `{"name": "...", "values": [...]}`. Labels pair with values by position. A `pie` chart with `series` instead of `values` uses the first series. A `candle` chart with no `candles` builds approximate candles from `values`.

### Examples

**TradingView live ticker** (no data needed, pulls live market data):
```
[chart:{"type":"tv","symbol":"TVC:GOLD","interval":"W","title":"Gold weekly"}]
```

**Line chart with custom data:**
```
[chart:{"type":"line","title":"Monthly Revenue","data":{"labels":["Jan","Feb","Mar","Apr"],"values":[4200,5800,4900,7100]}}]
```

**Multi-series line chart:**
```
[chart:{"type":"line","title":"Growth","data":{"labels":["Q1","Q2","Q3","Q4"],"series":[{"name":"Users","values":[100,250,480,720]},{"name":"Revenue","values":[10,35,90,180]}]}}]
```

**Candlestick chart with OHLC data:**
```
[chart:{"type":"candle","title":"BTC Weekly","data":{"labels":["W1","W2","W3"],"candles":[{"open":42000,"high":44000,"low":41000,"close":43500},{"open":43500,"high":45000,"low":42500,"close":44800},{"open":44800,"high":46000,"low":43000,"close":43200}]}}]
```

**Bar chart:**
```
[chart:{"type":"bar","title":"Revenue by Region","data":{"labels":["US","EU","Asia"],"values":[5200,3800,2900]}}]
```

**Pie chart:**
```
[chart:{"type":"pie","title":"Market Share","data":{"labels":["Chrome","Safari","Firefox"],"values":[65,20,15]}}]
```

### Validation

- The JSON must parse, and `type` must be one of the six types above.
- `tv` needs a non-empty string `symbol`. Every other type needs a `data` object whose `labels` is an array and which has at least one of `values`, `series` or `candles`. Whichever of these is present must be an array. The items inside are not checked.
- A marker that is complete but fails parsing or validation is removed from the text and no chart is drawn. A `[chart:` with no balanced closing `}]` is left in the text as written.
- Several chart markers in one reply are all rendered, below the message text.

### TradingView symbols

| Asset | Symbol |
|-------|--------|
| Gold | `TVC:GOLD` |
| Silver | `TVC:SILVER` |
| Bitcoin | `BITSTAMP:BTCUSD` |
| Ethereum | `BITSTAMP:ETHUSD` |
| Apple | `NASDAQ:AAPL` |
| Tesla | `NYSE:TSLA` |
| EUR/USD | `FX:EURUSD` |
| S&P 500 | `SP:SPX` |
| US Dollar Index | `TVC:DXY` |
| Uranium | `NYMEX:UX1!` |

**Intervals:** `1` (1 minute), `5`, `15`, `60`, `D` (daily), `W` (weekly), `M` (monthly). The value is passed to TradingView unchanged. Default: `W`.

The widget loads TradingView's embed script in the browser, so the browser needs access to `s3.tradingview.com`. Nerve's content security policy already allows it.

### Rules for agents

- Put each chart marker on its own line.
- The marker text is stripped from the visible message, so add context before or after it.
- Keep labels short (they need to fit on chart axes).
- For real financial instruments, prefer `tv` (live data, interactive, no manual data needed).
- For custom or computed data, use `line`, `area`, `candle`, `bar` or `pie`.
- 3 to 12 data points is the sweet spot for readability.

### How agents learn about charts

The `nerve-rich-output` skill documents the chart markers, with the TradingView symbols in its `references/charts.md`. See [How agents learn about them](#how-agents-learn-about-them).

### Implementation

- **Parser and validation**: `src/features/charts/extractCharts.ts`, `extractChartMarkers()` (bracket-balanced extraction) and `isValidChartData()`.
- **Router**: `src/features/charts/InlineChart.tsx` dispatches to the renderer by type. It is lazy-loaded from `src/features/chat/transcript/Charts.tsx`. `BarFigure` draws `bar`, and `pie` uses Recharts.
- **TradingView**: `src/features/charts/TradingViewWidget.tsx` injects TradingView's official embed script.
- **Lightweight Charts**: `src/features/charts/LightweightChart.tsx` renders `line`, `area` and `candle`.

---

## Kanban markers

Lets agents propose task changes on the kanban board. The server parses the markers from the result of a kanban task run, turns them into proposals, and strips them from the result stored on the task.

These markers work only in kanban task results. In an ordinary chat session they are not parsed or stripped and show up as plain text.

### Format

**Create a task:**

```
[kanban:create]{"title":"Fix login timeout bug","priority":"high","description":"Users report 504 errors after 30s"}[/kanban:create]
```

**Update an existing task:**

```
[kanban:update]{"id":"fix-login-timeout-bug","status":"done","result":"Fixed the timeout by increasing the keepalive"}[/kanban:update]
```

The closing tag must repeat the opening type. The payload must be a single JSON object.

### Limits and what is skipped

- At most 5 valid markers are used per result. Further ones are ignored.
- Each JSON payload is limited to 2048 bytes (UTF-8, after trimming). Larger markers are skipped.
- A marker is silently skipped if its JSON is malformed, is not an object, has no non-empty string `title` (create), or has no non-empty string `id` (update).
- A valid marker can still fail when the proposal is created. The proposal is dropped, with a warning in the server log, if `status` is not a built-in status or a status key of the board, or if `assignee` is invalid.
- Markers are stripped from the stored result only when at least one marker was valid. In that case every marker is removed, including skipped ones. If no marker is valid, the text is left unchanged.
- Values are not otherwise checked against the limits of the REST API (title length, label count and so on). Stay within the documented values.

### Create payload fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | `string` | Yes | Task title |
| `description` | `string` | No | Task description |
| `status` | `string` | No | `backlog`, `todo`, `in-progress`, `review`, `done`, `cancelled`, or a column key of the board. Defaults to the board's default status |
| `priority` | `string` | No | `critical`, `high`, `normal`, `low`. Defaults to the board's default priority |
| `assignee` | `string` | No | `"operator"` or `"agent:<agent id>"`. `agent:main` is rejected |
| `labels` | `string[]` | No | Tags |
| `model` | `string` | No | Model for execution |
| `thinking` | `string` | No | Thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, `max`, or `ultra`. The gateway clamps to what the execution model supports |
| `dueAt` | `number` | No | Due date (epoch ms) |
| `estimateMin` | `number` | No | Estimated minutes |

### Update payload fields

Only the fields below are applied. Any other field in an update payload is ignored.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | `string` | Yes | Task ID to update |
| `title` | `string` | No | New title |
| `description` | `string` | No | New description |
| `status` | `string` | No | New status |
| `priority` | `string` | No | New priority |
| `assignee` | `string` | No | New assignee |
| `labels` | `string[]` | No | Replaces the labels |
| `result` | `string` | No | Result text |

Task IDs are slugs made from the title: lowercase, non-alphanumeric runs become `-`, at most 30 characters, with `-2`, `-3` and so on added when a slug is taken (for example `fix-login-timeout-bug`). They are not UUIDs.

### How it works

1. A kanban run starts. The prompt Nerve sends contains the task title and description only. It does not mention markers and does not include the task ID, so an agent must learn the marker syntax (and any IDs) from its own instructions.
2. The agent includes `[kanban:create]` or `[kanban:update]` markers in its final message. Only the last assistant message of the run is read (for a message made of several parts, the first text part).
3. When the run finishes, the server's run poller reads that message. `POST /api/kanban/tasks/:id/complete` does the same for a `result` sent to it, unless the request carries an `error`.
4. Each valid marker creates a proposal in the kanban store.
5. The markers are stripped from the result text stored on the task.
6. The proposal appears on the Desk and under **Proposals** on the local **Nerve** board in Tasks. These proposals do not change Workboard tasks.
7. The operator approves or rejects it.

When the board config `proposalPolicy` is `"auto"` (the default is `"confirm"`), step 7 is skipped and proposals are applied immediately. That means the task named by an update marker's `id` must already exist: if it does not, no proposal is stored, the server logs a warning, and the marker is still stripped from the result. With `"confirm"`, the same update is stored as a pending proposal and fails when the operator approves it.

### Example

An agent working on a task might output:

```
I've completed the auth refactoring. I also noticed two related issues.

[kanban:create]{"title":"Add rate limiting to login endpoint","priority":"high","labels":["security"]}[/kanban:create]
[kanban:create]{"title":"Update auth documentation","priority":"low","labels":["docs"]}[/kanban:create]
```

The result stored on the task: "I've completed the auth refactoring. I also noticed two related issues."

Two proposals are created for the operator to review.

### Implementation

- **Parser**: `server/lib/parseMarkers.ts`, `parseKanbanMarkers()` and `stripKanbanMarkers()` (regex extraction with JSON validation).
- **Integration**: `server/routes/kanban.ts`, `pollSessionCompletion()`, `pollFallbackSessionCompletion()` (the assignee-root launch path, the default on macOS) and the `POST /api/kanban/tasks/:id/complete` handler.
- **Proposals**: `server/lib/kanban-store.ts`, `createProposal()` (status and assignee checks, auto policy) and `approveProposal()`.
- **Frontend**: `src/features/kanban/ProposalInbox.tsx`, shown from `KanbanHeader.tsx`.

---

## Where markers are processed

**While a reply streams**, `extractStreamDelta()` in `src/features/chat/operations/streamEventHandler.ts` strips TTS and chart markers from the accumulated text. A marker appears as raw text until its closing `]` (or `}]`) has arrived. The live bubble uses a lighter markdown renderer than finished messages.

**For a finished reply and for history**, `processChatMessages()` in `src/features/chat/operations/loadHistory.ts` handles each message in this order:

1. TTS markers are stripped (`extractTTSMarkers`).
2. Chart markers are extracted and attached to the message (`extractCharts.ts`).
3. Image references are extracted (assistant messages only, see Images below).
4. The remaining text is rendered with `src/features/markdown/MarkdownRenderer.tsx`: GitHub-flavoured markdown, math, `<details>` disclosures, flow diagrams, highlighted code, workspace path links and Google Maps embeds.

The visible text has no markers. Charts and extracted images are drawn below the message text. The speech for a live reply comes from the TTS text that `extractFinalMessage()` pulls out of the final event. Kanban markers are not part of this pipeline.

---

## Math

Math is plain markdown rendering with KaTeX, not a marker. Nothing is stripped.

### Format

| Delimiters | Kind |
|------------|------|
| `$...$` and `\(...\)` | Inline |
| `$$...$$` and `\[...\]` | Display |

### Rules for agents

- A single `$` pair is math only when the opening `$` is followed by a non-space character and does not follow a letter or digit, and the closing `$` follows a non-space character and is not followed by a letter or digit. This keeps prose like "costs $5 and $10" or `$HOME/$USER` as text.
- For display math, put `$$` or `\[` alone on a line and end the block on the line that ends with `$$` or `\]`. A block that never closes stays plain text.
- Inside a paragraph, `\[...\]` is math only if it is padded with whitespace on both sides or contains a backslash or a caret. This keeps `\[1\]` as text.
- A fenced code block with the language `math` is shown as code, not typeset.
- KaTeX runs with `trust` off (no `\href` and similar commands), `maxSize` 100 and `maxExpand` 1000, which bound the size of an expression and macro expansion.
- Math is typeset in finished messages. A reply that is still arriving shows the raw text until it completes.

### Implementation

- **Delimiters**: `src/features/markdown/remarkTexMath.ts`, a custom micromark extension (not `remark-math`).
- **Typesetting and options**: `src/features/markdown/MarkdownRenderer.tsx` (`rehype-katex` with `REHYPE_KATEX_OPTIONS`).

---

## Google Maps embeds

A Google Maps embed link is shown as an inline map. This is plain markdown rendering, not a marker.

### Format

```
[View map](https://www.google.com/maps/embed?pb=...)
```

Use the `src` URL of the iframe that Google Maps gives under Share, "Embed a map". An agent cannot click through that, so the skill gives it a form it can write from a place's coordinates, which centres the map there (`!1d` is the visible width in meters, `!2d` the longitude and `!3d` the latitude):

```
https://www.google.com/maps/embed?pb=!1m14!1m12!1m3!1d3000!2d-74.0445!3d40.6892!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!5e0!3m2!1sen!2sus!4v1700000000000
```

This form was checked in a browser. Nerve only tests the URL shape, so wrong coordinates draw a map of the wrong place.

### Rules for agents

- The link must be the only content of its paragraph. A link inside a sentence is not embedded.
- The URL must be `https`, on the host `www.google.com`, with the path `/maps/embed` and a non-empty `pb` parameter.
- Ordinary Maps links (`/maps/place/...`, short links) stay normal clickable links, because Google does not allow them to be framed.
- The link text stays visible and the map appears below it. Maps are embedded in finished chat messages, not in a reply that is still arriving.

### Implementation

- `src/features/markdown/MarkdownRenderer.tsx`, `getGoogleMapsEmbedUrl()`, enabled by the `embedGoogleMaps` prop that `src/features/chat/transcript/Reading.tsx` passes.
- The content security policy allows framing `https://www.google.com` (`server/middleware/security-headers.ts`).

---

## Images

An assistant message shows images from three text patterns, which Nerve extracts and strips from the text, and from images the gateway attaches to the reply.

### Format

```
![Chart of results](/tmp/results.png)

MEDIA: /tmp/results.png

https://example.com/results.png
```

- A markdown image `![alt](url)`.
- A line that starts with `MEDIA:` followed by a path or URL (the OpenClaw convention).
- A bare `http(s)` URL alone on its own line.

In all three the URL, ignoring any `?query`, must end in `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg` or `.avif`. The images are shown under the message text and open in a lightbox.

### Rules for agents

- A local path (starting with `/`, `./` or `~`) is loaded through `GET /api/files`, which only serves those image types from `/tmp`, `~/.openclaw` and the `MEMORY_DIR` directory. Use an absolute path in one of those places, and leave any `?query` off it. The extractor accepts `/tmp/results.png?v=1`, but `/api/files` takes the whole string as the file path, so the extension check fails and the image does not load (403).
- Other URLs are used as written. Nerve's content security policy allows images only from its own origin and from `data:` and `blob:` sources, so a remote image URL is extracted but the browser does not load it. Prefer local files.
- A markdown image whose URL has no image extension is not extracted, and assistant messages never render markdown images inline, so it shows nothing.
- Images that the agent delivers as a reply attachment (for example a generated image) need no syntax. The gateway puts an image block in the message with a path under `/api/chat/media/outgoing/`, and Nerve loads it through its `GET /api/chat-media` proxy, which passes only that path shape and only raster image types. An `attachment` block (the message tool's files) whose type is an image is shown the same way; other attachments, such as HTML documents, are not shown inline.

### Implementation

- `src/features/chat/extractImages.ts`, `extractImages()`, called from `loadHistory.ts` for assistant messages.
- `src/features/chat/operations/loadHistory.ts`, `gatewayMediaImage()` for gateway attachments.
- `server/routes/files.ts` (`/api/files`) and `server/routes/chat-media.ts` (`/api/chat-media`).

---

## Flow diagrams

A fenced code block whose language is exactly `flow` holds a JSON object of nodes and edges, and is drawn as a diagram of rows with connectors. An invalid block, or one with an unknown field, is shown as a code block. The field reference is `src/features/markdown/FLOW_SPEC.md`, and the agent-facing copy is `skills/nerve-rich-output/references/flow.md`.

### Implementation

- **Parser and layout**: `src/features/markdown/flowSpec.ts`, `parseFlowSpec()`.
- **Drawing**: `src/features/markdown/FlowBlock.tsx`, reached from the `code` component of `MarkdownRenderer.tsx` for the `flow` language class.

---

## Bar lists

A fenced code block whose language is exactly `bars` renders a ranked list of labelled bars with values, optional per-item colours, a note and a source chip, at the fence's position in the reply. It is the form for one metric across 2 to 30 items (sorted comparisons, rankings); `[chart:{"type":"bar"}]` stays for grouped series and charts below the text. An invalid payload, or a `bars-json` fence, is shown as a code block. The field reference is `src/features/markdown/BARS_SPEC.md`, and the agent-facing copy is the "Bar list" section of the skill.

### Rules for agents

- Label the unit (`unit` or the title), add a `note` when figures are approximate, and cite `sources` (http or https URLs) when the data came from the web.
- A `color` is `#RGB`, `#RRGGBB` or a theme token; anything else is ignored. Source URLs that are not http(s) are dropped.
- Like flow and math, the list is drawn when the reply is final; while it streams the fence shows as code.

### Implementation

- **Parser**: `src/features/markdown/barsSpec.ts`, `parseBarsSpec()`; it keeps only validated colours and URLs, so nothing else reaches a `style` or `href`.
- **Drawing**: `src/features/markdown/BarsBlock.tsx`, plain DOM styled by `.markdown-bars` in `src/index.css`, reached from the `code` component of `MarkdownRenderer.tsx` for the `bars` language class (which also drops the outer `<pre>`).
- Tests: `barsSpec.test.ts` and `BarsBlock.test.tsx` (fills, colours, the source chip, hostile colours and URLs, inline placement, streaming, search).

---

## Collapsible sections

OpenClaw tells every webchat turn that the surface renders `<details>`, so agents write it.

```
<details>
<summary>Full output</summary>

Markdown works in here.

</details>
```

### Rules for agents

- Put a blank line after the summary line and before `</details>`. A single line (`<details><summary>S</summary>text</details>`) and a block with no blank lines also work, but the blank-line form is the one with predictable markdown.
- Only `<details>` (or `<details open>`), `<summary>` and the closing tags are read. A tag with any other attribute does not match, and every other HTML tag is shown as text, including `<b>` or `<code>` inside the summary: write the summary as plain text or markdown. An unclosed `<details>` stays text.
- Like math, a disclosure is built when the reply is finished; while it streams the tags show as text.

### Implementation

- `src/features/markdown/remarkDetails.ts`, a remark plugin on the markdown tree (not `rehype-raw`). It matches the five tags exactly, builds `details` and `summary` nodes itself without copying attributes, and re-parses the markdown inside the fragments micromark leaves in `html` nodes, so GFM, math and code fences work inside and disclosures nest.
- Styling: `.markdown-content details` in `src/index.css`.
- Tests: `src/features/markdown/remarkDetails.test.tsx`, including `<script>`, `<img onerror>`, `<iframe>`, event-handler attributes and `javascript:` links, which all stay inert.

---

## Workspace path links and bead links

- **Workspace paths.** With a handler (chat, the bead viewer and documents have one), text such as `/workspace/notes/plan.md`, `workspace/notes/plan.md` or `file:///workspace/notes/plan.md` becomes a link that opens the file in the workspace browser. So do absolute host paths under a configured prefix, and shorthand aliases. The path must be a whole whitespace-delimited token (trailing punctuation, backticks, quotes and `<>` around it are fine), in text or in an inline code span. A markdown link to a path without a scheme (`[plan](notes/plan.md)`, `[plan](/workspace/notes/plan.md#risks)`) opens the same way, and a `#fragment` is split off first. Prefixes and aliases come from the agent's `CHAT_PATH_LINKS.json` (seeded with `/workspace/`, the workspace root and the home workspace folders).
- **Bead links.** `[label](bead:<id>)` opens the bead in the beads viewer. The id is a prefix, a dash and a suffix with no dots or slashes. `bead:///absolute/repo/.beads#<id>` names a repository.

### Implementation

- `src/features/markdown/inlineReferences.tsx` (`renderInlinePathReferences`) and the `a` component in `MarkdownRenderer.tsx`.
- `src/features/chat/chatPathLinksConfig.ts` (prefixes and aliases) and `src/features/beads/links.ts` (`parseBeadLinkHref`).

---

## Code, tables and GFM

Fenced code blocks with a language get copy and save-to-file buttons. JavaScript, TypeScript, Python, Bash, JSON, CSS, HTML, XML, Markdown, YAML, SQL, diff, Rust and Go (and their usual short names) are coloured with `highlight.js` (output sanitised); any other language, including `text`, `console`, `output` and `log`, is shown as plain text and never guessed. The language is read as the leading letters, digits and underscores of the fence's tag, so a tag such as `javascript-output` is read as `javascript` and coloured as JavaScript. `remark-gfm` adds tables (wrapped so wide ones scroll), task lists, strikethrough, footnotes and bare-URL autolinks. Headings get stable ids, so `[text](#heading-id)` scrolls inside the message (and footnote links likewise); in chat the page address does not change, so another reply with the same heading or footnote is never scrolled to. In a document the address gets the `#heading-id`, and the document opens at that heading. A fence with the language `math` is shown as LaTeX source, and one with the language `flow` is a diagram.

A `diff` or `patch` fence is drawn as the changes of each file it names: the path and how many lines came and went in the head, the lines under it. It reads what `git diff` prints and also the short form, `--- a/<path>`, `+++ b/<path>` and the changed lines without `@@` headings. A fence without an added or removed line stays a code block.

### Implementation

- `src/features/chat/patch.ts` (`parsePatch`) and `DiffBlock` in `src/features/chat/DiffView.tsx` for `diff` fences.
- `src/features/markdown/MarkdownRenderer.tsx` (`CodeBlock`, `remarkStableHeadingIds`) and `src/features/markdown/CodeBlockActions.tsx`.
