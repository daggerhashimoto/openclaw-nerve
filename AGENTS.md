# Instructions for agents working in this repo

## Never write inline comments in code files

An inline comment is a comment that shares a line with code: after it (`x = 1; // why`) or inside it (`f(/* retries */ 3)`, `<div>{/* note */}</div>`). A block comment that starts or ends on a line with code counts too. This applies to every code file, in any language, including tests, scripts, styles and config.

Wrong:

```ts
const CACHE_TTL_MS = 60_000; // new workspaces must show up quickly
```

Right:

```ts
// New workspaces must show up quickly.
const CACHE_TTL_MS = 60_000;
```

Better still, make the code clear enough to need no comment. When one is needed, put it on its own line above the code. In an otherwise empty block, such as a `catch`, put it on its own line inside the block.

The only exceptions are directives that a tool reads on that line (such as `eslint-disable-line` or `@vite-ignore`) and license text.

## Everything else

Follow [CONTRIBUTING.md](CONTRIBUTING.md), and [DESIGN.md](DESIGN.md) for UI work.
