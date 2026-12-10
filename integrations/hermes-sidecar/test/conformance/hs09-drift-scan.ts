/**
 * HS-09 drift guard: what Nerve's code asks of a gateway, read from its source with the TypeScript
 * parser (no type checking, so it takes about a second for the whole tree).
 *
 * It finds:
 * - **methods**: calls of every function that sends a gateway request. The functions are found,
 *   not listed: one that builds a request frame (`{type: 'req', method}`) from a parameter, one
 *   that passes a parameter on as the method of another such call, a value typed as an RPC function
 *   (`(method, params, …) => …`), a name taken from `useGateway()`, an alias of any
 *   of these (`const call = rpcRef.current`), and any callee whose name says `rpc`. The method of a
 *   call is read from a literal, a constant (in the file, or exported by another), an object of
 *   constants, a `for … of` over an array of literals, or either side of a `?:`. A call whose method
 *   cannot be read that way is reported as unresolved, so nothing slips by as a variable.
 * - **every string literal that names a published method** (one with a dot in its name), wherever it
 *   is: the backstop for a call through a helper this scan cannot see, and the way a check of the
 *   advertised list (`useGatewayLacks('cron.list')`) shows up: Nerve's behaviour depends on whether
 *   the sidecar advertises that method, so the manifest has to say.
 * - **tools**: the same, for functions that post `/tools/invoke` (`invokeGatewayTool`).
 * - **events**: names compared with an event (`msg.event === 'chat'`, `switch (frame.event)`,
 *   `['chat', 'agent'].includes(event.event)`).
 *
 * The scan is a guard, not a proof. What it cannot read is reported, never skipped, and the test
 * that uses it says why each such place is fine.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface Source {
  /** Path relative to the repository root, `/`-separated. */
  file: string;
  text: string;
}

export interface Site {
  file: string;
  line: number;
  /** The callee or construct, as written (`rpc`, `gatewayRpcCall`, `msg.event ===`). */
  via: string;
  /** The argument as written, for an unresolved site. */
  arg?: string;
}

export interface ScanResult {
  methods: Map<string, Site[]>;
  tools: Map<string, Site[]>;
  events: Map<string, Site[]>;
  /** Literals anywhere that name a published method (dotted names only). */
  methodLiterals: Map<string, Site[]>;
  /** Method calls whose method the scan could not read. */
  unresolvedMethods: Site[];
  /** Tool calls whose tool the scan could not read. */
  unresolvedTools: Site[];
  /** The functions found to send a request: name → index of the method argument. */
  methodHelpers: Map<string, number>;
  toolHelpers: Map<string, number>;
}

export interface ScanOptions {
  /** Every method of the published schema (for the literal backstop). */
  publishedMethods: ReadonlySet<string>;
}

/** Nerve's own browser and server code, without tests: what the manifest has to cover. */
export function readNerveSources(repo: string): Source[] {
  const out: Source[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'test' && entry.name !== '__tests__') walk(full);
      } else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name)) {
        out.push({ file: path.relative(repo, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(path.join(repo, 'src'));
  walk(path.join(repo, 'server'));
  return out;
}

// ─── Helpers over the syntax tree ─────────────────────────────────────────────

type FnLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;

function isFnLike(node: ts.Node): node is FnLike {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)
      || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)) current = current.expression;
    else if (ts.isAwaitExpression(current)) current = current.expression;
    else return current;
  }
}

function nameOf(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isStringLiteral(node)) return node.text;
  return null;
}

/** The name a function is known by: its own, the variable or property it is assigned to, or the `useCallback` result's. */
function fnName(fn: FnLike): string | null {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return nameOf(fn.name);
  let parent: ts.Node = fn.parent;
  // useCallback(fn, deps), useMemo(() => fn), wrappers of one function
  while (ts.isCallExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)) parent = parent.parent;
  if (ts.isVariableDeclaration(parent)) return nameOf(parent.name);
  if (ts.isPropertyAssignment(parent)) return nameOf(parent.name);
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const left = parent.left;
    if (ts.isPropertyAccessExpression(left)) return left.name.text;
    if (ts.isIdentifier(left)) return left.text;
  }
  return null;
}

/** The index of a function's parameter named `name` (also as a destructured property), or -1. */
function paramIndex(fn: FnLike, name: string): number {
  return fn.parameters.findIndex((param) => {
    if (ts.isIdentifier(param.name)) return param.name.text === name;
    if (ts.isObjectBindingPattern(param.name)) return param.name.elements.some((el) => nameOf(el.name) === name);
    return false;
  });
}

/** The innermost enclosing function that has a parameter named `name`. */
function ownerOfParam(node: ts.Node, name: string): { fn: FnLike; index: number } | null {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (isFnLike(current)) {
      const index = paramIndex(current, name);
      if (index >= 0) return { fn: current, index };
    }
  }
  return null;
}

/** `rpc`, `deps.rpc`, `this.rpc`, `rpcRef.current` → the name a callee goes by; null for others. */
function calleeName(expr: ts.Expression): string | null {
  const callee = unwrap(expr);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) {
    if (callee.name.text === 'current' && ts.isIdentifier(callee.expression)) return `${callee.expression.text}.current`;
    return callee.name.text;
  }
  return null;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function add(map: Map<string, Site[]>, key: string, site: Site): void {
  const list = map.get(key) ?? [];
  list.push(site);
  map.set(key, list);
}

/**
 * An RPC function's type: `(method, params, …)` (or `(tool, args, …)`), as every one in Nerve is
 * declared. A predicate over a method name (`(method: string) => boolean`) is not one.
 */
function rpcFunctionType(type: ts.TypeNode | undefined, param: 'method' | 'tool'): boolean {
  if (!type || !ts.isFunctionTypeNode(type) || type.parameters.length < 2) return false;
  return nameOf(type.parameters[0].name) === param && nameOf(type.parameters[1].name) === (param === 'method' ? 'params' : 'args');
}

// ─── The scan ─────────────────────────────────────────────────────────────────

interface Parsed {
  file: string;
  sf: ts.SourceFile;
  /** Every node of the file, in document order, collected once. */
  nodes: ts.Node[];
}

function collect(sf: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [];
  const walk = (node: ts.Node) => {
    nodes.push(node);
    node.forEachChild(walk);
  };
  walk(sf);
  return nodes;
}

export function scanNerve(sources: readonly Source[], options: ScanOptions): ScanResult {
  const parsed: Parsed[] = sources.map(({ file, text }) => {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(js|mjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    return { file, sf, nodes: collect(sf) };
  });
  const nodesOf = new Map(parsed.map((p) => [p.sf, p.nodes]));
  const visit = (sf: ts.SourceFile, fn: (node: ts.Node) => void): void => {
    for (const node of nodesOf.get(sf)!) fn(node);
  };

  // String constants and objects of string constants, by name, across every file (imports are by
  // name); and every name each file declares, so a file's own variable is never read as another's constant
  const constants = new Map<string, Set<string>>();
  const objects = new Map<string, Map<string, Set<string>>>();
  const arrays = new Map<string, Set<string>>();
  const declared = new Map<ts.SourceFile, Map<string, Set<string> | null>>();
  const literalOf = (expr: ts.Expression): string | null => {
    const value = unwrap(expr);
    return ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) ? value.text : null;
  };
  for (const { sf } of parsed) {
    const own = new Map<string, Set<string> | null>();
    declared.set(sf, own);
    visit(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
      const name = node.name.text;
      const list = node.parent;
      const isConst = ts.isVariableDeclarationList(list) && Boolean(list.flags & ts.NodeFlags.Const);
      const local = node.initializer && isConst ? literalOf(node.initializer) : null;
      // A name declared twice in a file, once not as a literal, cannot be read from its declaration
      if (local !== null && own.get(name) !== null) own.set(name, new Set([...(own.get(name) ?? []), local]));
      else own.set(name, null);
      if (!node.initializer || !isConst) return;
      const init = unwrap(node.initializer);
      const literal = literalOf(init);
      if (literal !== null) {
        const set = constants.get(name) ?? new Set();
        set.add(literal);
        constants.set(name, set);
      } else if (ts.isObjectLiteralExpression(init)) {
        const props = objects.get(name) ?? new Map<string, Set<string>>();
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key = nameOf(prop.name);
          const value = literalOf(prop.initializer);
          if (key && value !== null) props.set(key, new Set([...(props.get(key) ?? []), value]));
        }
        objects.set(name, props);
      } else if (ts.isArrayLiteralExpression(init) && init.elements.every((el) => literalOf(el as ts.Expression) !== null)) {
        arrays.set(name, new Set(init.elements.map((el) => literalOf(el as ts.Expression)!)));
      }
    });
  }

  // RPC function types (type aliases whose function type's first parameter is `method` / `tool`)
  const rpcTypes = { method: new Set<string>(), tool: new Set<string>() };
  for (const { sf } of parsed) {
    visit(sf, (node) => {
      if (!ts.isTypeAliasDeclaration(node)) return;
      if (rpcFunctionType(node.type, 'method')) rpcTypes.method.add(node.name.text);
      if (rpcFunctionType(node.type, 'tool')) rpcTypes.tool.add(node.name.text);
    });
  }

  const helpers = { method: new Map<string, number>(), tool: new Map<string, number>() };

  // Sinks: a function that builds a request frame from its parameter, or posts /tools/invoke with one
  for (const { sf } of parsed) {
    visit(sf, (node) => {
      if (!ts.isObjectLiteralExpression(node)) return;
      const props = new Map<string, ts.ObjectLiteralElementLike>();
      for (const prop of node.properties) {
        const key = ts.isShorthandPropertyAssignment(prop) ? prop.name.text : ts.isPropertyAssignment(prop) ? nameOf(prop.name) : null;
        if (key) props.set(key, prop);
      }
      const typeProp = props.get('type');
      const isReq = typeProp && ts.isPropertyAssignment(typeProp) && literalOf(typeProp.initializer) === 'req';
      const field = isReq ? 'method' : null;
      if (!field) return;
      const prop = props.get(field)!;
      const valueName = prop && ts.isShorthandPropertyAssignment(prop) ? prop.name.text
        : prop && ts.isPropertyAssignment(prop) && ts.isIdentifier(unwrap(prop.initializer)) ? (unwrap(prop.initializer) as ts.Identifier).text : null;
      if (!valueName) return;
      const owner = ownerOfParam(node, valueName);
      const name = owner ? fnName(owner.fn) : null;
      if (owner && name) helpers.method.set(name, owner.index);
    });
    // /tools/invoke: a fetch to a URL ending in /tools/invoke whose body carries a `tool` parameter
    visit(sf, (node) => {
      if (!ts.isCallExpression(node) || calleeName(node.expression) !== 'fetch' || node.arguments.length === 0) return;
      if (!/\/tools\/invoke/.test(node.arguments[0].getText(sf))) return;
      for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
        if (!isFnLike(current)) continue;
        const index = paramIndex(current, 'tool');
        const name = fnName(current);
        if (index >= 0 && name) helpers.tool.set(name, index);
        break;
      }
    });
  }

  /** Names bound to an RPC function in one file: typed as one, taken from useGateway(), or aliases. */
  const boundCache = new Map<string, { size: number; bound: Map<string, number> }>();
  const boundNames = (sf: ts.SourceFile, kind: 'method' | 'tool'): Map<string, number> => {
    const cacheKey = `${kind}:${sf.fileName}`;
    const cached = boundCache.get(cacheKey);
    if (cached && cached.size === helpers[kind].size) return cached.bound;
    const bound = new Map<string, number>(helpers[kind]);
    boundCache.set(cacheKey, { size: helpers[kind].size, bound });
    const isRpcType = (type: ts.TypeNode | undefined) => Boolean(type) && (
      rpcFunctionType(type, kind)
      || (ts.isTypeReferenceNode(type!) && ts.isIdentifier(type!.typeName) && rpcTypes[kind].has(type!.typeName.text)));
    let grew = true;
    while (grew) {
      grew = false;
      const bind = (name: string | null, index = 0) => {
        if (name && !bound.has(name)) {
          bound.set(name, index);
          grew = true;
        }
      };
      visit(sf, (node) => {
        // Typed as an RPC function: a parameter, a variable, a property of an interface or type literal
        if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) && isRpcType(node.type)) {
          if (ts.isIdentifier(node.name)) bind(node.name.text);
        }
        if (!ts.isVariableDeclaration(node) || !node.initializer) return;
        const init = unwrap(node.initializer);
        // const { rpc } = useGateway(); const { rpc: call } = useGateway()
        if (kind === 'method' && ts.isObjectBindingPattern(node.name) && ts.isCallExpression(init) && calleeName(init.expression) === 'useGateway') {
          for (const el of node.name.elements) {
            if (nameOf(el.propertyName ?? el.name) === 'rpc') bind(nameOf(el.name));
          }
        }
        if (!ts.isIdentifier(node.name)) return;
        // const call = rpc; const call = rpcRef.current; const rpcRef = useRef(rpc)
        const from = calleeName(init);
        if (from && bound.has(from)) bind(node.name.text, bound.get(from));
        if (ts.isCallExpression(init) && calleeName(init.expression) === 'useRef' && init.arguments[0]) {
          const ref = calleeName(init.arguments[0]);
          if (ref && bound.has(ref)) bind(`${node.name.text}.current`, bound.get(ref));
        }
      });
    }
    return bound;
  };

  const isRpcName = (name: string, kind: 'method' | 'tool') => kind === 'method' && /rpc/i.test(name.replace(/\.current$/, ''));

  // A function that passes its own parameter on as the method of a call becomes a helper too
  for (let round = 0, grew = true; grew && round < 10; round++) {
    grew = false;
    for (const { sf } of parsed) {
      for (const kind of ['method', 'tool'] as const) {
        const bound = boundNames(sf, kind);
        visit(sf, (node) => {
          if (!ts.isCallExpression(node)) return;
          const callee = calleeName(node.expression);
          if (!callee) return;
          const index = bound.get(callee) ?? (isRpcName(callee, kind) ? 0 : undefined);
          if (index === undefined || !node.arguments[index]) return;
          const arg = unwrap(node.arguments[index]);
          if (!ts.isIdentifier(arg)) return;
          const owner = ownerOfParam(node, arg.text);
          const name = owner ? fnName(owner.fn) : null;
          if (owner && name && !helpers[kind].has(name)) {
            helpers[kind].set(name, owner.index);
            grew = true;
          }
        });
      }
    }
  }

  const result: ScanResult = {
    methods: new Map(),
    tools: new Map(),
    events: new Map(),
    methodLiterals: new Map(),
    unresolvedMethods: [],
    unresolvedTools: [],
    methodHelpers: helpers.method,
    toolHelpers: helpers.tool,
  };

  /** The values an argument can take, or null when the scan cannot tell. */
  const resolve = (sf: ts.SourceFile, node: ts.Expression): string[] | null => {
    const expr = unwrap(node);
    const literal = literalOf(expr);
    if (literal !== null) return [literal];
    if (ts.isConditionalExpression(expr)) {
      const a = resolve(sf, expr.whenTrue);
      const b = resolve(sf, expr.whenFalse);
      return a && b ? [...a, ...b] : null;
    }
    if (ts.isIdentifier(expr)) {
      // A parameter: what the caller passes cannot be read here
      if (ownerOfParam(expr, expr.text)) return null;
      // The variable of a `for (const x of LIST)` over literals
      for (let current: ts.Node | undefined = expr.parent; current; current = current.parent) {
        if (!ts.isForOfStatement(current)) continue;
        const decl = current.initializer;
        if (ts.isVariableDeclarationList(decl) && decl.declarations.some((d) => nameOf(d.name) === expr.text)) {
          const iterable = unwrap(current.expression);
          if (ts.isArrayLiteralExpression(iterable)) {
            const values = iterable.elements.map((el) => literalOf(el as ts.Expression));
            return values.every((v) => v !== null) ? values as string[] : null;
          }
          if (ts.isIdentifier(iterable) && arrays.has(iterable.text)) return [...arrays.get(iterable.text)!];
          return null;
        }
      }
      const own = declared.get(sf)?.get(expr.text);
      if (own !== undefined) return own ? [...own] : null;
      const values = constants.get(expr.text);
      return values ? [...values] : null;
    }
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      const values = objects.get(expr.expression.text)?.get(expr.name.text);
      return values ? [...values] : null;
    }
    return null;
  };

  for (const { file, sf } of parsed) {
    const bound = { method: boundNames(sf, 'method'), tool: boundNames(sf, 'tool') };
    visit(sf, (node) => {
      // Calls
      if (ts.isCallExpression(node)) {
        const callee = calleeName(node.expression);
        for (const kind of ['method', 'tool'] as const) {
          if (!callee) continue;
          const index = bound[kind].get(callee) ?? (isRpcName(callee, kind) ? 0 : undefined);
          if (index === undefined) continue;
          const arg = node.arguments[index];
          if (!arg) continue;
          const site: Site = { file, line: lineOf(sf, node), via: callee };
          const plain = unwrap(arg);
          // A callee taken for an RPC function by its name only, called with what is no method (a timeout, options)
          if (!bound[kind].has(callee) && !(ts.isIdentifier(plain) || ts.isStringLiteral(plain) || ts.isTemplateLiteral(plain)
            || ts.isPropertyAccessExpression(plain) || ts.isConditionalExpression(plain) || ts.isElementAccessExpression(plain))) continue;
          // The helper's own parameter: its callers are read instead
          if (ts.isIdentifier(plain) && ownerOfParam(node, plain.text) && helpers[kind].has(fnName(ownerOfParam(node, plain.text)!.fn) ?? '')) continue;
          const values = resolve(sf, arg);
          if (values === null) {
            (kind === 'method' ? result.unresolvedMethods : result.unresolvedTools).push({ ...site, arg: arg.getText(sf).slice(0, 120) });
          } else {
            for (const value of values) add(kind === 'method' ? result.methods : result.tools, value, site);
          }
        }
        // ['chat', 'agent'].includes(msg.event)
        if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'includes' && node.arguments[0]) {
          const target = unwrap(node.arguments[0]);
          const list = unwrap(node.expression.expression);
          if (isEventRef(target) && ts.isArrayLiteralExpression(list)) {
            for (const el of list.elements) {
              const value = literalOf(el as ts.Expression);
              if (value !== null) add(result.events, value, { file, line: lineOf(sf, node), via: `[…].includes(${target.getText(sf)})` });
            }
          }
        }
      }
      // msg.event === 'chat' (either side)
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind)) {
        const [left, right] = [unwrap(node.left), unwrap(node.right)];
        const pair = isEventRef(left) ? [left, right] : isEventRef(right) ? [right, left] : null;
        const value = pair ? literalOf(pair[1]) : null;
        if (pair && value !== null) add(result.events, value, { file, line: lineOf(sf, node), via: `${pair[0].getText(sf)} ${node.operatorToken.getText(sf)}` });
      }
      // switch (msg.event) { case 'chat': … }
      if (ts.isSwitchStatement(node) && isEventRef(unwrap(node.expression))) {
        for (const clause of node.caseBlock.clauses) {
          if (!ts.isCaseClause(clause)) continue;
          const value = literalOf(clause.expression);
          if (value !== null) add(result.events, value, { file, line: lineOf(sf, clause), via: `switch (${node.expression.getText(sf)})` });
        }
      }
      // Any literal that names a published method with a dot in it
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes('.') && options.publishedMethods.has(node.text)) {
        add(result.methodLiterals, node.text, { file, line: lineOf(sf, node), via: 'literal' });
      }
    });
  }
  return result;
}

/** `msg.event`, `frame.event`, `event.event`, a variable named `event` or `eventName`. */
function isEventRef(node: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'event';
  if (ts.isIdentifier(node)) return node.text === 'event' || node.text === 'eventName';
  return false;
}
