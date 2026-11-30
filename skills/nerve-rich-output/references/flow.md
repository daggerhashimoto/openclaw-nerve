# Flow diagram fields

A fenced block whose language is exactly `flow` (not `flow-json` or `Flow`) holds one JSON object. Nerve lays it out as rows from the first nodes to the last, draws the connectors, and needs no scrolling at any width. The source may be up to 64,000 characters.

## Fields

| Field | Required | Notes |
|---|---|---|
| `title` | no | Short caption above the diagram. Up to 140 characters. |
| `subtitle` | no | One supporting line. Up to 240 characters. |
| `nodes` | yes | 1 to 40 entries. With no edges the nodes stack in the order written. |
| `nodes[].id` | yes | Unique in the block. Up to 64 characters. |
| `nodes[].label` | yes | 1 to 120 characters, shown in the card. |
| `nodes[].detail` | no | A muted second line. Up to 240 characters. |
| `nodes[].icon` | no | One of the icon names below. An unknown name draws no icon and is not an error. |
| `nodes[].tone` | no | `neutral` (default), `live` (blue), `operator` (orange), `green`, `purple`, `red`. An unknown tone becomes neutral. |
| `edges` | no | 0 to 120 entries. |
| `edges[].from`, `edges[].to` | yes | Node ids. Both must exist; a node cannot link to itself; each from/to pair may appear once. |
| `edges[].label` | no | Up to 60 characters, drawn on the connector. |
| `edges[].kind` | no | `flow` (default), `branch`, or `return`. Branching is just several edges leaving one node. `return` is listed under the diagram as a footnote instead of an arrow going back up. |
| `groups` | no | 0 to 8 entries of `{ "label": "...", "nodes": ["id", ...] }`. The label is printed above the first row that holds a member. Annotation only. |

Any other field, in the object, a node, an edge or a group, makes the whole block fall back to a plain code block. So does invalid JSON, an unknown node id in an edge or group, or a limit exceeded.

## Icons

`alert`, `bot`, `brain`, `check`, `check-circle`, `circle`, `clock`, `cloud`, `code`, `cpu`, `database`, `eye`, `file`, `filter`, `gauge`, `git-branch`, `git-merge`, `globe`, `inbox`, `layers`, `lock`, `message`, `package`, `plug`, `refresh`, `route`, `scale`, `search`, `send`, `server`, `settings`, `shield`, `sparkles`, `split`, `terminal`, `user`, `workflow`, `wrench`, `zap`.

## Layout and narrow screens

- Cycles are allowed. An edge that would point back up the diagram (or is marked `return`) is shown beneath it as a return link.
- On a narrow screen the rows stack as full-width cards and connectors become text chips such as `Run tests to Ship`, so labels on branch edges matter.
- Keep it to about 4 to 12 nodes. A diagram with a row of five or more nodes stacks sooner on a phone.

## Example with branches, a merge and a retry

````
```flow
{
  "title": "Decision flow",
  "subtitle": "One request, three lanes, one verification gate",
  "nodes": [
    { "id": "intake", "label": "Incoming task", "detail": "user message or scheduled trigger", "icon": "inbox" },
    { "id": "router", "label": "Decision layer", "detail": "classify, score, route", "icon": "git-branch", "tone": "live" },
    { "id": "rules", "label": "Deterministic", "detail": "code and rules", "icon": "cpu", "tone": "green" },
    { "id": "small", "label": "Small model", "detail": "simple tasks", "icon": "zap", "tone": "operator" },
    { "id": "strong", "label": "Strong model", "detail": "complex tasks", "icon": "brain", "tone": "purple" },
    { "id": "verify", "label": "Verification", "detail": "tests and policies", "icon": "shield" }
  ],
  "edges": [
    { "from": "intake", "to": "router" },
    { "from": "router", "to": "rules", "label": "rules", "kind": "branch" },
    { "from": "router", "to": "small", "label": "simple", "kind": "branch" },
    { "from": "router", "to": "strong", "label": "complex", "kind": "branch" },
    { "from": "rules", "to": "verify" },
    { "from": "small", "to": "verify" },
    { "from": "strong", "to": "verify" },
    { "from": "verify", "to": "router", "label": "retry", "kind": "return" }
  ],
  "groups": [
    { "label": "Decision", "nodes": ["router"] },
    { "label": "Execution", "nodes": ["verify"] }
  ]
}
```
````
