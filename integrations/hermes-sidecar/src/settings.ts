/**
 * Settings of the parts the core does not own: each method group, the tools facade and the
 * protocol hardening declare their own environment settings in their own file, with
 * `defineSettings`, and read the parsed value with `ctx.settings.get(spec)`.
 *
 * - Every setting is an environment variable named `HERMES_SIDECAR_<SOMETHING>`. A name the core
 *   already uses, or one two owners both read, is a startup problem.
 * - Problems are collected and reported together with the core's (config.ts), and like those they
 *   name the variable and what is wrong with it, never its value.
 * - Tests pass settings as a plain object (`startHarness({ env })`, `startSidecar({ env })`); the
 *   process environment is only read by the CLI entry.
 */

export interface SettingsReader {
  /** A text setting; undefined when unset and no default. */
  string(name: string, options?: { default?: string; maxLength?: number; pattern?: RegExp; patternHint?: string }): string | undefined;
  integer(name: string, options: { default: number; min: number; max: number }): number;
  /** `1/true/yes/on` or `0/false/no/off`, any case. */
  boolean(name: string, options?: { default?: boolean }): boolean;
  oneOf<T extends string>(name: string, values: readonly T[], fallback: T): T;
  /** A comma-separated list; empty items dropped. */
  list(name: string, options?: { maxItems?: number; pattern?: RegExp; patternHint?: string }): string[];
  /** Report a problem found while validating values together (never put a value in it). */
  problem(message: string): void;
}

export interface SettingsSpec<T> {
  /** Who owns these settings: a method group's name, `tools`, `hardening`, `probes`. */
  readonly owner: string;
  readonly parse: (read: SettingsReader) => T;
}

export function defineSettings<T>(owner: string, parse: (read: SettingsReader) => T): SettingsSpec<T> {
  return { owner, parse };
}

/** Names the core reads itself (config.ts); an owner may not declare them. */
export const CORE_SETTING_NAMES: ReadonlySet<string> = new Set([
  'HERMES_URL', 'HERMES_API_KEY', 'HERMES_SIDECAR_HOST', 'HERMES_SIDECAR_PORT', 'HERMES_SIDECAR_TOKEN',
  'HERMES_SIDECAR_STATE_DIR', 'HERMES_SIDECAR_AGENT_ID', 'HERMES_SIDECAR_LOG_LEVEL', 'HERMES_SIDECAR_FRAME_LOG',
  'HERMES_SIDECAR_HERMES_TIMEOUT_MS', 'HERMES_SIDECAR_ALLOW_NON_LOOPBACK', 'HERMES_SIDECAR_ALLOW_INSECURE_HERMES',
]);

const NAME_RE = /^HERMES_SIDECAR_[A-Z0-9_]{1,64}$/;
const TRUE = new Set(['1', 'true', 'yes', 'on']);
const FALSE = new Set(['0', 'false', 'no', 'off']);

export type Env = Readonly<Record<string, string | undefined>>;

/** The parsed settings of every owner, by spec. */
export class SettingsStore {
  private readonly values = new Map<SettingsSpec<unknown>, unknown>();

  /** @internal */
  set(spec: SettingsSpec<unknown>, value: unknown): void {
    this.values.set(spec, value);
  }

  /** The parsed settings of a spec; throws for a spec that was not declared to the sidecar. */
  get<T>(spec: SettingsSpec<T>): T {
    if (!this.values.has(spec as SettingsSpec<unknown>)) {
      throw new Error(`settings of ${spec.owner} were not declared: add them to the group's \`settings\` (or the tools, hardening or probes module)`);
    }
    return this.values.get(spec as SettingsSpec<unknown>) as T;
  }

  /** Whether a spec was parsed (tests). */
  has(spec: SettingsSpec<unknown>): boolean {
    return this.values.has(spec);
  }
}

/**
 * Parse every spec from `env`. Returns the store and every problem found, each naming its
 * variable and never its value.
 */
export function parseSettings(specs: readonly SettingsSpec<unknown>[], env: Env): { store: SettingsStore; problems: string[] } {
  const store = new SettingsStore();
  const problems: string[] = [];
  const readBy = new Map<string, string>();
  for (const spec of specs) {
    if (store.has(spec)) continue;
    const claim = (name: string): boolean => {
      if (!NAME_RE.test(name)) {
        problems.push(`${spec.owner} declares the setting ${name.slice(0, 80)}, which is not of the form HERMES_SIDECAR_<NAME>`);
        return false;
      }
      if (CORE_SETTING_NAMES.has(name)) {
        problems.push(`${spec.owner} declares ${name}, which the core already reads`);
        return false;
      }
      const other = readBy.get(name);
      if (other && other !== spec.owner) {
        problems.push(`${name} is declared by both ${other} and ${spec.owner}`);
        return false;
      }
      readBy.set(name, spec.owner);
      return true;
    };
    const raw = (name: string): string | undefined => {
      const value = env[name];
      return value === undefined ? undefined : value.trim();
    };
    const reader: SettingsReader = {
      string(name, options = {}) {
        if (!claim(name)) return options.default;
        const value = raw(name);
        if (!value) return options.default;
        if (options.maxLength !== undefined && value.length > options.maxLength) {
          problems.push(`${name} must be at most ${options.maxLength} characters`);
          return options.default;
        }
        if (options.pattern && !options.pattern.test(value)) {
          problems.push(`${name} ${options.patternHint ?? 'has an invalid format'}`);
          return options.default;
        }
        return value;
      },
      integer(name, options) {
        if (!claim(name)) return options.default;
        const value = raw(name);
        if (!value) return options.default;
        const number = Number(value);
        if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(number) || number < options.min || number > options.max) {
          problems.push(`${name} must be an integer from ${options.min} to ${options.max}`);
          return options.default;
        }
        return number;
      },
      boolean(name, options = {}) {
        const fallback = options.default ?? false;
        if (!claim(name)) return fallback;
        const value = raw(name)?.toLowerCase();
        if (!value) return fallback;
        if (TRUE.has(value)) return true;
        if (FALSE.has(value)) return false;
        problems.push(`${name} must be one of 1, 0, true, false, yes, no, on, off`);
        return fallback;
      },
      oneOf(name, values, fallback) {
        if (!claim(name)) return fallback;
        const value = raw(name);
        if (!value) return fallback;
        const match = values.find((v) => v === value.toLowerCase());
        if (match === undefined) {
          problems.push(`${name} must be one of ${values.join(', ')}`);
          return fallback;
        }
        return match;
      },
      list(name, options = {}) {
        if (!claim(name)) return [];
        const value = raw(name);
        if (!value) return [];
        const items = value.split(',').map((item) => item.trim()).filter(Boolean);
        if (options.maxItems !== undefined && items.length > options.maxItems) {
          problems.push(`${name} has more than ${options.maxItems} items`);
          return [];
        }
        if (options.pattern && items.some((item) => !options.pattern!.test(item))) {
          problems.push(`${name} ${options.patternHint ?? 'has an item with an invalid format'}`);
          return [];
        }
        return items;
      },
      problem(message) {
        problems.push(`${spec.owner}: ${message}`);
      },
    };
    try {
      store.set(spec, spec.parse(reader));
    } catch (err) {
      problems.push(`${spec.owner}: its settings could not be read (${err instanceof Error ? err.name : 'error'})`);
    }
  }
  return { store, problems };
}
