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

Tool directives follow the same rule. Use the form that stands on its own line: `eslint-disable-next-line`, never `eslint-disable-line`. Inside a call, break the line:

```ts
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(config as any).auth = false;

const routes = await import(
  /* @vite-ignore */
  ROUTES_PATH
);
```

The only exception is a legally required notice that cannot be placed on its own line.

## Everything else

Follow [CONTRIBUTING.md](CONTRIBUTING.md), and [DESIGN.md](DESIGN.md) for UI work.
