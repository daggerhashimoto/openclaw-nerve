# Bar lists

A fenced code block whose language is `bars` renders a ranked list of labelled
bars in chat, at the fence's position in the reply. The body is JSON; no chart
library, HTML or scripts are involved. If the payload is not valid JSON, or
breaks one of the rules below, the renderer falls back to a normal code block
with the raw source. While a reply streams, the unfinished fence shows as code
until the reply is final.

Each row has the label on the left, the value on the right (tabular numerals,
never wrapped) and a rounded track under them filled to `value / max`. The
default fill is the neutral secondary text colour; an item's `color` replaces
it. Under the list sit an optional note and a source chip. The figure is a plate
like the flow diagram, capped at 44rem, and never needs a horizontal scrollbar.
A long label is cut with an ellipsis and keeps its full text as a tooltip.

The source chip reads `<first title> +N` (one source shows just its title) and
is a button: it opens a list of links under the footer, with
`target="_blank" rel="noopener noreferrer"`, and closes on a second click or
Escape.

## Example

````markdown
```bars
{
  "title": "Sugar per 100 ml",
  "unit": "g",
  "max": 4,
  "sort": "desc",
  "items": [
    { "label": "Sprite", "value": 3.8 },
    { "label": "7UP", "value": 3.7 },
    { "label": "Coca-Cola", "value": 3.65, "color": "#E41E2B" },
    { "label": "Dr Pepper", "value": 3.5, "color": "#7A2335" },
    { "label": "Club soda", "value": 3.25 }
  ],
  "note": "Approximate industry figures, not official manufacturer specifications.",
  "sources": [
    { "title": "Power Brands", "url": "https://example.com/power-brands-sugar" },
    { "title": "Beverage Review", "url": "https://example.com/beverage-review" }
  ]
}
```
````

## Fields

| Field | Required | Notes |
| --- | --- | --- |
| `items` | yes | 1 to 30 entries, see below. |
| `items[].label` | yes | A non-empty string of at most 80 characters. |
| `items[].value` | yes | A finite number of at least 0. A string such as `"3.5"` is invalid. |
| `items[].color` | no | `#RGB`, `#RRGGBB`, or a token: `accent` (the theme's warm highlight), `chart-1` to `chart-5` (the chart palette), `muted` (the neutral default). Anything else is ignored and the bar keeps the default fill. |
| `title` | no | A caption above the list, up to 140 characters (longer is cut). It names the figure for screen readers. |
| `unit` | no | A suffix after each value, up to 16 characters (longer is cut). A space is added before it, except before `%` and degree signs. |
| `decimals` | no | Decimal places for every value, 0 to 4 (larger numbers are capped). Defaults to the most decimals any value is written with, capped at 4, so `3.8` beside `3.65` shows `3.80`. |
| `max` | no | The value a full track stands for, greater than 0. Defaults to the largest value. A value above it fills the track. |
| `sort` | no | `desc`, `asc` or `none` (the default, which keeps the order written). Equal values keep the order written. |
| `note` | no | A muted line under the list, up to 400 characters (longer is cut). |
| `sources` | no | Up to 8 entries of `{ "title": "...", "url": "..." }`. |
| `sources[].url` | yes | An `http` or `https` URL. An entry with any other URL (or none) is dropped, and the chip is omitted when none are left. |
| `sources[].title` | no | Up to 80 characters; defaults to the URL's host. |

Unknown fields are ignored. Everything that is cosmetic (colour, source URL) is
dropped quietly when invalid, and a `title`, `unit`, `note` or source title over
its limit is cut to it; everything that decides what the list says (`items`,
labels, values, `sort`, `max`, `decimals`, the types of the other fields)
makes the whole block invalid.

## Safety

Colours and URLs are the two author-controlled strings that reach an attribute.
A colour is kept only as a validated hex literal or one of the fixed theme
tokens, and the renderer maps a token to a CSS variable of its own; no other
text reaches a `style` attribute. A source URL must parse as `http` or `https`
and is stored in its normalised form, so `javascript:`, `data:` and relative
URLs never reach an `href`. All text is rendered as text.

## Accessibility

- The figure is named by its title (`aria-labelledby`), or "Bar list" without
  one.
- The rows are a list, and each value is text in the row, so the list reads as
  "Sprite 3.80 g" without the tracks, which are hidden from assistive
  technology.
- The chip has `aria-expanded` and `aria-controls`; Escape closes the list,
  returns focus to the chip and does not reach other Escape handlers. On phones
  the chip and links have a 44px touch target.

## In chat

- Message search finds the labels: the search looks in the message text, and
  the figure marks matches in its labels, title, note and source titles.
- Copy copies the message text, so it copies the raw fence.
- Streaming shows the lightweight renderer's code block until the reply is
  final, then the figure replaces it.

The canonical sample is `barsSample.ts` (`BARS_SAMPLE_SPEC`,
`BARS_SAMPLE_MARKDOWN`), covered by `barsSpec.test.ts` and `BarsBlock.test.tsx`.
The parser is `barsSpec.ts` and the figure is `BarsBlock.tsx`, styled by
`.markdown-bars` in `src/index.css`.
