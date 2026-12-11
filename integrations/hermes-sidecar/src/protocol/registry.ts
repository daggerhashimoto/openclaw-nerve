/**
 * The method registry: every method group registers its handlers here, and hello-ok advertises
 * exactly the methods that have one. A group with no handlers advertises nothing.
 *
 * Method groups are listed once, in methods/index.ts. A later task fills its own group's module and
 * the manifest entry for it; it does not edit this file or server.ts.
 */
import type { SettingsSpec } from '../settings.js';
import type { Connection } from './connection.js';

/** What a handler knows about the call besides its params. */
export interface CallInfo {
  /** The connection's id, for logs and per-connection state. */
  connId: string;
  /** The scopes the connection was granted at connect. */
  scopes: ReadonlySet<string>;
  /** Runs `fn` once the response to this request has been sent. */
  afterResponse(fn: () => void): void;
  /**
   * The connection the request came on: per-connection state (`connection.data(owner, init)`),
   * targeted sends. Absent for a call made inside the sidecar (`ctx.invoke`).
   */
  connection?: Connection;
}

export type MethodHandler<Ctx> = (params: Readonly<Record<string, unknown>>, ctx: Ctx, call: CallInfo) => unknown;

export interface MethodGroup<Ctx> {
  /** The group's name, as its module is named (chat, sessions, cron, ...). */
  name: string;
  /** Its implemented methods. Empty until the card that owns the group fills it. */
  handlers: Readonly<Record<string, MethodHandler<Ctx>>>;
  /** Events the group sends, advertised in hello-ok `features.events`. */
  events?: readonly string[];
  /**
   * Called once at startup with the shared context, for a group that must watch runs or poll
   * Hermes. The returned function is called at shutdown. Not called for a disabled group.
   */
  attach?(ctx: Ctx): void | (() => void | Promise<void>);
  /** The group's own environment settings (settings.ts); read them with `ctx.settings.get(spec)`. */
  settings?: SettingsSpec<unknown>;
  /**
   * Whether the group runs in this sidecar, decided once at startup (from its settings, or by
   * probing Hermes; startup waits a few seconds at most). A disabled group advertises nothing and
   * is not attached; its manifest entries can still say `implemented`. Absent: always enabled.
   */
  enabled?(ctx: Ctx): boolean | Promise<boolean>;
  /**
   * Hermes sessions of the group's own (throwaway sessions a one-shot run makes, say) that the
   * session list leaves out: true for a session id (or lineage root id) to hide. Applies while the
   * group is enabled; it must be quick and must not throw (a throw counts as false).
   */
  excludeSession?(hermesId: string): boolean;
}

export interface RegisteredMethod<Ctx> {
  name: string;
  group: string;
  scope: string;
  handler: MethodHandler<Ctx>;
}

export class MethodRegistry<Ctx> {
  private readonly byName = new Map<string, RegisteredMethod<Ctx>>();
  private readonly eventNames: string[];
  readonly groups: readonly MethodGroup<Ctx>[];

  /**
   * @param groups every method group
   * @param scopeOf the operator scope a method needs (from the manifest); a method with no known
   *   scope cannot be registered, so nothing reaches a client without a declared scope
   * @param baseEvents events the protocol layer itself sends (connect.challenge, tick, shutdown)
   */
  constructor(groups: readonly MethodGroup<Ctx>[], scopeOf: (method: string) => string | null, baseEvents: readonly string[] = []) {
    this.groups = groups;
    const events = new Set(baseEvents);
    for (const group of groups) {
      for (const [name, handler] of Object.entries(group.handlers)) {
        if (name === 'connect') throw new Error('connect is handled by the protocol layer, not a method group');
        const existing = this.byName.get(name);
        if (existing) throw new Error(`method ${name} is registered by both ${existing.group} and ${group.name}`);
        const scope = scopeOf(name);
        if (!scope) throw new Error(`method ${name} (group ${group.name}) has no scope in the manifest`);
        this.byName.set(name, { name, group: group.name, scope, handler });
      }
      for (const event of group.events ?? []) events.add(event);
    }
    this.eventNames = [...events].sort();
  }

  /** Every implemented method, sorted: what hello-ok advertises. */
  methods(): string[] {
    return [...this.byName.keys()].sort();
  }

  events(): string[] {
    return [...this.eventNames];
  }

  lookup(method: string): RegisteredMethod<Ctx> | null {
    return this.byName.get(method) ?? null;
  }
}
