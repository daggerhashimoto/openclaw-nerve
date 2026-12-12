/**
 * Conformance drift guard: what Nerve's code asks of a gateway, read from its source with the TypeScript
 * parser and binder (names are resolved to their declarations, imports included; there is no type
 * checking, so it takes about two seconds for the whole tree).
 *
 * It finds:
 * - **methods**: calls of every function that sends a gateway request. The functions are found,
 *   not listed: one that builds a request frame (`{type: 'req', method}`) from a parameter, one
 *   that passes any of its parameters on as the method of another such call (every such parameter
 *   is followed, through wrappers of any depth), a value typed as an RPC function
 *   (`(method, params, …) => …`), a name taken from `useGateway()`, an alias of any
 *   of these (`const call = rpcRef.current`), and any callee whose name says `rpc`. The method of a
 *   call is read through the binding its argument names: a literal, a `const` (in the file, or
 *   imported), a property of a `const` object, a `for … of` over an array of literals, or either side
 *   of a `?:`. A call whose method cannot be read that way (a parameter, a destructured value, a
 *   `let`) is reported as unresolved, so nothing slips by as a variable.
 * - **every string literal that names a published method** (one with a dot in its name), wherever it
 *   is: the backstop for a call through a helper this scan cannot see; and **every published method
 *   named in a check of the advertised list** (`useGatewayLacks('cron.list')`,
 *   `gatewayKnownToLack('health')`, `methods.has('status')`), dotted or not: Nerve's behaviour
 *   depends on whether the sidecar advertises that method, so the manifest has to say.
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
  /** Literals that name a published method: dotted ones anywhere, any in a check of the advertised list. */
  methodLiterals: Map<string, Site[]>;
  /** Method calls whose method the scan could not read. */
  unresolvedMethods: Site[];
  /** Tool calls whose tool the scan could not read. */
  unresolvedTools: Site[];
  /** The functions found to send a request: name → the indices of the arguments that become its method. */
  methodHelpers: Map<string, number[]>;
  toolHelpers: Map<string, number[]>;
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

/** The declaration a function is known by: itself, or the variable or property it is the value of (through `useCallback` and the like). */
function fnDeclaration(fn: FnLike): ts.Node {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) return fn;
  let parent: ts.Node = fn.parent;
  while (ts.isCallExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)) parent = parent.parent;
  return ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) ? parent : fn;
}

/** The function a declaration stands for, when it is one: a function or method, or a variable or property set to one. */
function functionOf(decl: ts.Node): FnLike | null {
  if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) return decl;
  if (!(ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl)) || !decl.initializer) return null;
  let value: ts.Expression = decl.initializer;
  for (let hops = 0; hops < 4; hops++) {
    value = unwrap(value);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    // useCallback(fn, deps), useMemo(() => fn, deps): the function passed in
    if (ts.isCallExpression(value) && value.arguments[0]) value = value.arguments[0];
    else return null;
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

/** Where the sources sit for the binder (never read from disk). */
const ROOT = '/nerve';
const MODULE_SUFFIXES = ['.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx'];

/**
 * A program over the sources alone, for name resolution: imports between them resolve (relative
 * and `@/`), anything else (packages, the standard library) is left out.
 */
function bindSources(files: ReadonlyMap<string, ts.SourceFile>): ts.TypeChecker {
  const options: ts.CompilerOptions = { noEmit: true, allowJs: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.fileExists = (file) => files.has(file);
  host.readFile = (file) => files.get(file)?.text;
  host.getSourceFile = (file) => files.get(file);
  host.getCurrentDirectory = () => ROOT;
  host.getDefaultLibFileName = () => `${ROOT}/__no_lib__.d.ts`;
  host.resolveModuleNames = (names, containing) => names.map((name) => {
    const base = name.startsWith('.') ? path.posix.resolve(path.posix.dirname(containing), name)
      : name.startsWith('@/') ? `${ROOT}/src/${name.slice(2)}` : null;
    if (!base) return undefined;
    const stem = base.replace(/\.(js|mjs|ts|tsx)$/, '');
    for (const suffix of MODULE_SUFFIXES) {
      const file = stem + suffix;
      if (files.has(file)) return { resolvedFileName: file, extension: file.endsWith('.tsx') ? ts.Extension.Tsx : /\.m?js$/.test(file) ? ts.Extension.Js : ts.Extension.Ts, isExternalLibraryImport: false };
    }
    return undefined;
  });
  return ts.createProgram([...files.keys()], options, host).getTypeChecker();
}

/** A callee that checks the advertised method list: `gatewayLacks`, `useGatewayLacks`, `gatewayKnownToLack`, `gatewayLacksMethodNow`. */
const ADVERTISED_CHECK = /^(use)?[gG]ateway(Known)?(To)?Lacks?(Method)?(Now)?$/;
/** A receiver holding the advertised method list: `methods.has(…)`, `advertisedMethods.includes(…)`. */
const ADVERTISED_LIST = /methods$/i;

export function scanNerve(sources: readonly Source[], options: ScanOptions): ScanResult {
  const parsed: Parsed[] = sources.map(({ file, text }) => {
    const sf = ts.createSourceFile(`${ROOT}/${file}`, text, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(js|mjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    return { file, sf, nodes: collect(sf) };
  });
  const nodesOf = new Map(parsed.map((p) => [p.sf, p.nodes]));
  const visit = (sf: ts.SourceFile, fn: (node: ts.Node) => void): void => {
    for (const node of nodesOf.get(sf)!) fn(node);
  };
  const checker = bindSources(new Map(parsed.map((p) => [p.sf.fileName, p.sf])));
  const literalOf = (expr: ts.Expression): string | null => {
    const value = unwrap(expr);
    return ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) ? value.text : null;
  };

  // ─── Values, through bindings ──────────────────────────────────────────────

  const declarationOf = (expr: ts.Expression): ts.Declaration | null => {
    let symbol = checker.getSymbolAtLocation(expr);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [];
    return declarations.length === 1 ? declarations[0] : null;
  };

  const isConstDeclaration = (decl: ts.VariableDeclaration) => ts.isVariableDeclarationList(decl.parent) && Boolean(decl.parent.flags & ts.NodeFlags.Const);

  /** Declarations of properties some code assigns to (`cfg.name = …`, `delete cfg.name`): their initializer is no constant. */
  let written: Set<ts.Declaration> | null = null;
  const writtenProperties = (): Set<ts.Declaration> => {
    if (written) return written;
    written = new Set();
    const note = (target: ts.Expression) => {
      const left = unwrap(target);
      if (!ts.isPropertyAccessExpression(left) && !ts.isElementAccessExpression(left)) return;
      for (const decl of checker.getSymbolAtLocation(left)?.declarations ?? []) written!.add(decl);
    };
    for (const { sf } of parsed) {
      visit(sf, (node) => {
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) note(node.left);
        else if (ts.isDeleteExpression(node)) note(node.expression);
      });
    }
    return written;
  };

  /**
   * Whether a property's initializer is its value: the object literal holding it is a `const`'s
   * value (or a property of one that is), and no code writes the property.
   */
  const constantProperty = (decl: ts.PropertyAssignment): boolean => {
    if (writtenProperties().has(decl)) return false;
    let object: ts.Node = decl.parent;
    for (let hops = 0; hops < 8; hops++) {
      let holder: ts.Node = object.parent;
      while (ts.isAsExpression(holder) || ts.isSatisfiesExpression(holder) || ts.isParenthesizedExpression(holder) || ts.isTypeAssertionExpression(holder)) holder = holder.parent;
      if (ts.isVariableDeclaration(holder)) return isConstDeclaration(holder);
      if (!ts.isPropertyAssignment(holder) || writtenProperties().has(holder)) return false;
      object = holder.parent;
    }
    return false;
  };

  /** What an expression can be: the strings read, and whether every branch of it was read. */
  interface Read { values: string[]; complete: boolean }
  const UNREADABLE: Read = { values: [], complete: false };

  /** The strings an array can hold: an array literal of readable values, or a `const` set to one. */
  const arrayValues = (node: ts.Expression, depth: number): string[] | null => {
    const expr = unwrap(node);
    if (ts.isArrayLiteralExpression(expr)) {
      // Distinct names only, added one by one: lists spread into lists stay as small as the names in them
      const out = new Set<string>();
      for (const el of expr.elements) {
        const values = ts.isSpreadElement(el) ? arrayValues(el.expression, depth + 1) : resolve(el as ts.Expression, depth + 1);
        if (!values) return null;
        for (const value of values) out.add(value);
      }
      return [...out];
    }
    if (depth > 8 || !(ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr))) return null;
    const decl = declarationOf(expr);
    if (decl && ts.isVariableDeclaration(decl) && isConstDeclaration(decl) && decl.initializer) return arrayValues(decl.initializer, depth + 1);
    if (decl && ts.isPropertyAssignment(decl) && constantProperty(decl)) return arrayValues(decl.initializer, depth + 1);
    return null;
  };

  /** Every value an expression can be read to have, keeping the readable branches of one partly unreadable. */
  function read(node: ts.Expression, depth = 0): Read {
    if (depth > 8) return UNREADABLE;
    const expr = unwrap(node);
    const literal = literalOf(expr);
    if (literal !== null) return { values: [literal], complete: true };
    if (ts.isConditionalExpression(expr)) {
      const a = read(expr.whenTrue, depth + 1);
      const b = read(expr.whenFalse, depth + 1);
      return { values: [...a.values, ...b.values], complete: a.complete && b.complete };
    }
    if (!ts.isIdentifier(expr) && !ts.isPropertyAccessExpression(expr)) return UNREADABLE;
    const decl = declarationOf(expr);
    if (!decl) return UNREADABLE;
    if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
      // The variable of a `for (const x of LIST)`
      if (ts.isVariableDeclarationList(decl.parent) && ts.isForOfStatement(decl.parent.parent) && decl.parent.parent.initializer === decl.parent) {
        const values = arrayValues(decl.parent.parent.expression, depth + 1);
        return values ? { values, complete: true } : UNREADABLE;
      }
      return isConstDeclaration(decl) && decl.initializer ? read(decl.initializer, depth + 1) : UNREADABLE;
    }
    // A property is read from its initializer only while nothing can have changed it
    if (ts.isPropertyAssignment(decl)) return constantProperty(decl) ? read(decl.initializer, depth + 1) : UNREADABLE;
    if (ts.isEnumMember(decl) && decl.initializer) return read(decl.initializer, depth + 1);
    // A parameter, a destructured value, a `let`, a function: not readable here
    return UNREADABLE;
  }

  /** The values an argument can take, or null when the scan cannot tell. */
  function resolve(node: ts.Expression, depth = 0): string[] | null {
    const r = read(node, depth);
    return r.complete ? r.values : null;
  }

  /** The function and parameter index an identifier is bound to, when it names a parameter (destructured ones included). */
  const parameterOf = (decl: ts.Declaration | null): { fn: FnLike; index: number } | null => {
    let node: ts.Node | undefined = decl ?? undefined;
    while (node && ts.isBindingElement(node)) node = node.parent.parent;
    if (!node || !ts.isParameter(node) || !isFnLike(node.parent)) return null;
    return { fn: node.parent, index: node.parent.parameters.indexOf(node) };
  };
  const parameterBoundTo = (identifier: ts.Identifier) => parameterOf(declarationOf(identifier));

  // ─── The functions that send a request ─────────────────────────────────────

  // RPC function types (type aliases whose function type's first parameter is `method` / `tool`)
  const rpcTypes = { method: new Set<string>(), tool: new Set<string>() };
  for (const { sf } of parsed) {
    visit(sf, (node) => {
      if (!ts.isTypeAliasDeclaration(node)) return;
      if (rpcFunctionType(node.type, 'method')) rpcTypes.method.add(node.name.text);
      if (rpcFunctionType(node.type, 'tool')) rpcTypes.tool.add(node.name.text);
    });
  }

  /**
   * The helpers: each function that sends a request, by its declaration, with the indices of its
   * parameters that become the method (or tool). A call is matched to a helper by the declaration
   * its callee binds to; the names are kept for callees the binder cannot follow (a value
   * destructured from a hook, say) and for the report.
   */
  interface Helper { fn: FnLike; indices: Set<number> }
  const helpers = { method: new Map<ts.Node, Helper>(), tool: new Map<ts.Node, Helper>() };
  const helperNames = { method: new Map<string, Set<number>>(), tool: new Map<string, Set<number>>() };
  const helperSize = (kind: 'method' | 'tool') => [...helpers[kind].values()].reduce((n, helper) => n + helper.indices.size, 0);
  const addHelper = (kind: 'method' | 'tool', fn: FnLike, index: number): boolean => {
    const decl = fnDeclaration(fn);
    const helper = helpers[kind].get(decl) ?? { fn, indices: new Set<number>() };
    helpers[kind].set(decl, helper);
    const name = fnName(fn);
    if (name) helperNames[kind].set(name, new Set([...(helperNames[kind].get(name) ?? []), index]));
    if (helper.indices.has(index)) return false;
    helper.indices.add(index);
    return true;
  };
  /** Whether a function's parameter at `index` is one its helper entry forwards. */
  const forwards = (kind: 'method' | 'tool', fn: FnLike, index: number) => helpers[kind].get(fnDeclaration(fn))?.indices.has(index) ?? false;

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
      if (!(typeProp && ts.isPropertyAssignment(typeProp) && literalOf(typeProp.initializer) === 'req')) return;
      const prop = props.get('method');
      const valueDecl = prop && ts.isShorthandPropertyAssignment(prop) ? (checker.getShorthandAssignmentValueSymbol(prop)?.declarations?.[0] ?? null)
        : prop && ts.isPropertyAssignment(prop) && ts.isIdentifier(unwrap(prop.initializer)) ? declarationOf(unwrap(prop.initializer)) : null;
      const owner = parameterOf(valueDecl);
      if (owner) addHelper('method', owner.fn, owner.index);
    });
    // /tools/invoke: a fetch to a URL ending in /tools/invoke whose body carries a `tool` parameter
    visit(sf, (node) => {
      if (!ts.isCallExpression(node) || calleeName(node.expression) !== 'fetch' || node.arguments.length === 0) return;
      if (!/\/tools\/invoke/.test(node.arguments[0].getText(sf))) return;
      for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
        if (!isFnLike(current)) continue;
        const index = paramIndex(current, 'tool');
        if (index >= 0) addHelper('tool', current, index);
        break;
      }
    });
  }

  /** Names bound to an RPC function in one file: typed as one, taken from useGateway(), or aliases. */
  const boundCache = new Map<string, { size: number; bound: Map<string, Set<number>> }>();
  const boundNames = (sf: ts.SourceFile, kind: 'method' | 'tool'): Map<string, Set<number>> => {
    const cacheKey = `${kind}:${sf.fileName}`;
    const size = helperSize(kind);
    const cached = boundCache.get(cacheKey);
    if (cached && cached.size === size) return cached.bound;
    const bound = new Map<string, Set<number>>([...helperNames[kind]].map(([name, set]) => [name, new Set(set)]));
    boundCache.set(cacheKey, { size, bound });
    const isRpcType = (type: ts.TypeNode | undefined) => Boolean(type) && (
      rpcFunctionType(type, kind)
      || (ts.isTypeReferenceNode(type!) && ts.isIdentifier(type!.typeName) && rpcTypes[kind].has(type!.typeName.text)));
    let grew = true;
    while (grew) {
      grew = false;
      const bind = (name: string | null, indices: ReadonlySet<number> = new Set([0])) => {
        if (name && !bound.has(name)) {
          bound.set(name, new Set(indices));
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

  /**
   * How a call sends a request: its indices, the helper's function when it is known, and whether it
   * was recognised by name alone (`…rpc…`).
   *
   * A callee bound to a function declaration is that function, whatever its name: a plain name
   * (imports and renamed imports followed), or a member whose name is a helper's (`client.send`,
   * bound only then: binding a member makes the checker work out its object's type). A function
   * that is not a helper is still taken for a sender when its name says `rpc`, as any callee is. A
   * member that shares a helper's name but does not bind to it (`ws.send`) is not that helper; any
   * other callee falls back to names.
   */
  const callOf = (bound: Map<string, Set<number>>, node: ts.CallExpression, kind: 'method' | 'tool'): { callee: string; indices: ReadonlySet<number>; fn: FnLike | null; byName: boolean } | null => {
    const callee = calleeName(node.expression);
    if (!callee) return null;
    const expr = unwrap(node.expression);
    const memberOfHelperName = ts.isPropertyAccessExpression(expr) && helperNames[kind].has(callee);
    const decl = ts.isIdentifier(expr) || memberOfHelperName ? declarationOf(expr) : null;
    const byName = isRpcName(callee, kind) ? { callee, indices: new Set([0]), fn: null, byName: true } : null;
    if (decl && functionOf(decl)) {
      const helper = helpers[kind].get(decl);
      return helper ? { callee, indices: helper.indices, fn: helper.fn, byName: false } : byName;
    }
    const known = memberOfHelperName ? undefined : bound.get(callee);
    if (known) return { callee, indices: known, fn: null, byName: false };
    return byName;
  };

  /** An argument that cannot be a method name: a number, an object, a list, a function, a keyword value. */
  const plainlyNoMethod = (arg: ts.Expression) => ts.isNumericLiteral(arg) || ts.isObjectLiteralExpression(arg) || ts.isArrayLiteralExpression(arg)
    || ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) || ts.isPrefixUnaryExpression(arg)
    || arg.kind === ts.SyntaxKind.TrueKeyword || arg.kind === ts.SyntaxKind.FalseKeyword || arg.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(arg) && arg.text === 'undefined');

  // A function that passes any of its own parameters on as the method of a call becomes a helper
  // too, for that parameter. Repeated until nothing is added: the set of (helper, index) pairs is
  // finite, so a wrapper chain of any depth is followed to its end.
  for (let grew = true; grew;) {
    grew = false;
    for (const { sf } of parsed) {
      for (const kind of ['method', 'tool'] as const) {
        const bound = boundNames(sf, kind);
        visit(sf, (node) => {
          if (!ts.isCallExpression(node)) return;
          const call = callOf(bound, node, kind);
          if (!call) return;
          for (const index of call.indices) {
            const argument = node.arguments[index];
            if (!argument) continue;
            const arg = unwrap(argument);
            if (!ts.isIdentifier(arg)) continue;
            // The parameter this identifier is bound to, not one that happens to share its name
            const owner = parameterBoundTo(arg);
            if (owner && addHelper(kind, owner.fn, owner.index)) grew = true;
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
    methodHelpers: new Map([...helperNames.method].map(([name, set]) => [name, [...set].sort((a, b) => a - b)])),
    toolHelpers: new Map([...helperNames.tool].map(([name, set]) => [name, [...set].sort((a, b) => a - b)])),
  };

  /** A published method named in a check of the advertised method list (any name, dotted or not). */
  const advertisedCheck = (node: ts.CallExpression, sf: ts.SourceFile, file: string) => {
    const callee = unwrap(node.expression);
    const name = calleeName(callee);
    const listCheck = ts.isPropertyAccessExpression(callee) && (callee.name.text === 'has' || callee.name.text === 'includes')
      && ADVERTISED_LIST.test(calleeName(callee.expression) ?? '');
    if (!listCheck && !(name && ADVERTISED_CHECK.test(name))) return;
    for (const arg of node.arguments) {
      // The readable branches count even when another branch cannot be read
      for (const value of read(arg).values) {
        if (options.publishedMethods.has(value)) add(result.methodLiterals, value, { file, line: lineOf(sf, node), via: name ?? 'check' });
      }
    }
  };

  for (const { file, sf } of parsed) {
    const bound = { method: boundNames(sf, 'method'), tool: boundNames(sf, 'tool') };
    visit(sf, (node) => {
      // Calls
      if (ts.isCallExpression(node)) {
        advertisedCheck(node, sf, file);
        for (const kind of ['method', 'tool'] as const) {
          const call = callOf(bound[kind], node, kind);
          if (!call) continue;
          for (const index of call.indices) {
            // An omitted argument is the parameter's default, when it has one; without one nothing is sent
            const arg = node.arguments[index] ?? call.fn?.parameters[index]?.initializer;
            if (!arg) continue;
            const site: Site = { file, line: lineOf(sf, node), via: call.callee };
            const plain = unwrap(arg);
            // A callee taken for an RPC function by its name only, called with what cannot be a method (a timeout, options)
            if (call.byName && plainlyNoMethod(plain)) continue;
            // A parameter the enclosing helper forwards as a method (bound to it, not a local of the same name): its callers are read instead
            const owner = ts.isIdentifier(plain) ? parameterBoundTo(plain) : null;
            if (owner && forwards(kind, owner.fn, owner.index)) continue;
            const values = resolve(arg);
            if (values === null) {
              (kind === 'method' ? result.unresolvedMethods : result.unresolvedTools).push({ ...site, arg: arg.getText().slice(0, 120) });
            } else {
              for (const value of values) add(kind === 'method' ? result.methods : result.tools, value, site);
            }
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
