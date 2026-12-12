/**
 * The models Hermes can run, as model references (`<provider>/<model>`, mapping/models.ts), shared
 * by `models.list` (methods/models.ts) and `status` (methods/status.ts).
 *
 * Built from Hermes' model options (hermes/models.ts): only providers Hermes holds credentials for
 * (`authenticated: true`), and only model ids that survive the round trip through
 * `formatModelRef` and `parseModelRef`, so every reference listed is one the sessions group can split back into
 * the `provider` and `model` fields of a run body.
 *
 * Nerve asks often (the model picker on every room switch, `status` every 10 s per open tab), so
 * the options are cached per sidecar for `HERMES_SIDECAR_MODELS_CACHE_MS`, one read at a time.
 * When Hermes cannot be read, the last catalog is served for up to 10 minutes, marked stale.
 */
import type { HermesModelOptions } from '../hermes/models.js';
import { formatModelRef, parseModelRef } from '../mapping/models.js';
import { defineSettings } from '../settings.js';
import type { SidecarContext } from './context.js';

export const catalogSettings = defineSettings('models', (read) => ({
  cacheMs: read.integer('HERMES_SIDECAR_MODELS_CACHE_MS', { default: 30_000, min: 0, max: 600_000 }),
}));

/** How long the last catalog is served while Hermes cannot be read. */
export const STALE_CATALOG_MS = 10 * 60_000;
/** Models listed at most; Hermes' order decides which. */
export const MAX_CATALOG_MODELS = 4_000;

export interface CatalogModel {
  /** `<provider>/<model>` */
  ref: string;
  provider: string;
  model: string;
  /** Hermes' name for the provider (`OpenCode Go`), when it gave one. */
  providerName: string | null;
  /** The configured default model (config.yaml `model.default` on `model.provider`). */
  isDefault: boolean;
}

export interface Catalog {
  models: CatalogModel[];
  /**
   * What Hermes runs when a run names no model: the configured default as a reference, whether or
   * not its provider can run now. Null when none is configured, or it is not a reference.
   */
  configuredRef: string | null;
}

/** A provider and model as a reference, or null when the pair does not survive the round trip. */
function refOf(provider: string, model: string): string | null {
  const ref = formatModelRef({ provider, model });
  const back = parseModelRef(ref);
  return back && back.provider === provider && back.model === model ? ref : null;
}

/**
 * The catalog of one model options answer (pure). At most `maxModels` rows, in Hermes' order; the
 * configured default of a provider that can run always has one of them, however many rows the
 * providers before it fill (a catalog without it would lose Nerve's primary model).
 */
export function buildCatalog(options: HermesModelOptions, maxModels = MAX_CATALOG_MODELS): Catalog {
  const configuredRef = options.provider && options.model ? refOf(options.provider, options.model) : null;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  // A row Hermes has no credentials for is a setup hint, not something it can run
  // (hermes_cli/inventory.py:848 `_apply_picker_hints`, :703 `_append_unconfigured_rows`)
  const runnable = options.providers.filter((row) => row.authenticated);
  let defaultPending = configuredRef !== null && runnable.some((row) => row.slug === options.provider);
  for (const row of runnable) {
    const ids = [...row.models];
    // The configured default on a provider that can run is listed even when the provider's catalog
    // does not name it (a model typed into config.yaml): Hermes runs it for every run without a model.
    // Assumption: the evidence only shows a default that the provider row lists.
    if (row.slug === options.provider && options.model && !ids.includes(options.model)) ids.unshift(options.model);
    for (const model of ids) {
      const ref = refOf(row.slug, model);
      if (!ref || seen.has(ref)) continue;
      const isDefault = ref === configuredRef;
      // The last free row is kept for the default while it is still to come
      if (models.length >= maxModels - (defaultPending && !isDefault ? 1 : 0)) {
        if (!defaultPending) return { models, configuredRef };
        continue;
      }
      seen.add(ref);
      if (isDefault) defaultPending = false;
      models.push({ ref, provider: row.slug, model, providerName: row.name, isDefault });
    }
  }
  return { models, configuredRef };
}

export interface CatalogRead {
  catalog: Catalog;
  /** When the options were read from Hermes (ms). */
  at: number;
  /** Hermes could not be read just now; this is the last catalog it gave. */
  stale: boolean;
}

/** The cached catalog of one sidecar. */
export class ModelCatalog {
  private last: { catalog: Catalog; at: number } | null = null;
  /** The last read of Hermes failed; cleared only by a read that succeeds. */
  private failing = false;
  private loading: Promise<{ catalog: Catalog; at: number }> | null = null;
  private readonly read: () => Promise<HermesModelOptions>;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(read: () => Promise<HermesModelOptions>, options: { ttlMs: number; now?: () => number }) {
    this.read = read;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
  }

  /**
   * The catalog: cached while fresh, else read from Hermes (one read at a time). `fresh` skips the
   * cache. Throws when Hermes cannot be read and no catalog from the last 10 minutes is known.
   */
  async get(options: { fresh?: boolean } = {}): Promise<CatalogRead> {
    const last = this.last;
    // A cached catalog read after a failed refresh is still stale: Hermes has not answered since
    if (!options.fresh && last && this.now() - last.at < this.ttlMs) return { ...last, stale: this.failing };
    try {
      return { ...await this.load(), stale: false };
    } catch (err) {
      const kept = this.last;
      if (kept && this.now() - kept.at < STALE_CATALOG_MS) return { ...kept, stale: true };
      throw err;
    }
  }

  private load(): Promise<{ catalog: Catalog; at: number }> {
    if (this.loading) return this.loading;
    const loading = this.read().then((options) => {
      const entry = { catalog: buildCatalog(options), at: this.now() };
      this.last = entry;
      this.failing = false;
      return entry;
    }, (err: unknown) => {
      this.failing = true;
      throw err;
    });
    this.loading = loading;
    // Cleared whichever way it ends; the caller sees the rejection, nothing else does
    void loading.finally(() => {
      if (this.loading === loading) this.loading = null;
    }).catch(() => {});
    return loading;
  }
}

const catalogs = new WeakMap<SidecarContext, ModelCatalog>();

/** The catalog of this sidecar, made on first use. */
export function modelCatalog(ctx: SidecarContext): ModelCatalog {
  let catalog = catalogs.get(ctx);
  if (!catalog) {
    // A sidecar started with stand-in groups (tests) may not have declared the models settings
    const ttlMs = ctx.settings.has(catalogSettings) ? ctx.settings.get(catalogSettings).cacheMs : 30_000;
    catalog = new ModelCatalog(() => ctx.hermes.models.options(), { ttlMs });
    catalogs.set(ctx, catalog);
  }
  return catalog;
}
