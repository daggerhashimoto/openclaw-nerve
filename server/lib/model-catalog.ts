/**
 * The gateway's model catalog (`models.list`) in the shape Nerve's pickers read: one row per
 * `provider/model`, named with the harness that runs it, with the effort levels it offers.
 * Shared by the model picker's route (`routes/gateway.ts`) and that of Models in Settings.
 * @module
 */

/** The harness that runs a model: the gateway's agent runtime id and the name a person reads for it. */
export interface GatewayModelRuntime {
  id: string;
  label: string;
}

export interface GatewayModelInfo {
  id: string;
  /**
   * What session models are matched against: the alias, else the gateway's name, else the bare id.
   * The picker's text is built from `name`, `alias` and `runtime` instead (see `src/lib/modelLabels.ts`).
   */
  label: string;
  provider: string;
  /** The gateway's display name for the model (`models.list` `name`), sent when `label` shows an alias instead. */
  name?: string;
  alias?: string;
  /** The provider's display name from `models.list` (such as `OpenCode Go`). */
  providerName?: string;
  /** The harness that runs this model (`models.list` `agentRuntime`). Omitted when the gateway does not say. */
  runtime?: GatewayModelRuntime;
  configured: boolean;
  role: 'primary' | 'fallback' | 'allowed';
  /** Whether the gateway currently considers the model usable (omitted when unknown). */
  available?: boolean;
  /** Gateway catalog tags such as `default` or `configured`. */
  tags?: string[];
  /** Thinking levels this specific model supports, as reported by `models.list`. */
  thinkingLevels?: { id: string; label?: string }[];
  /** The level an unset thinking level resolves to for this model. */
  thinkingDefault?: string;
}

/** A row from the gateway's `models.list` response; fields are validated defensively. */
interface GatewayModelsListRow {
  id?: unknown;
  name?: unknown;
  provider?: unknown;
  providerName?: unknown;
  agentRuntime?: unknown;
  alias?: unknown;
  available?: unknown;
  tags?: unknown;
  thinkingLevels?: unknown;
  thinkingDefault?: unknown;
}

export interface ModelConfigHints {
  primary: string | null;
  fallbacks: string[];
  aliases: Map<string, string>;
  allowlisted: Set<string>;
}

const THINKING_LEVEL_ID = /^[a-z][a-z0-9_-]*$/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strip auth-profile suffixes (`model@provider:profile`) and surrounding whitespace. */
export function normalizeModelRef(value: string): string {
  return value.trim().split('@')[0]?.trim() || '';
}

function bareModelId(ref: string): string {
  const idx = ref.indexOf('/');
  return idx >= 0 ? ref.slice(idx + 1) : ref;
}

/**
 * Resolve a catalog id to a single config ref when only one config ref has that bare model id.
 * Provider catalogs commonly reuse ids (`gpt-6-luna` on both `openai` and `opencode-go`), so a
 * bare-id match is only safe when it is unambiguous.
 */
function uniqueBareMatch(
  catalogId: string,
  refs: Iterable<string>,
  catalogBareCounts?: ReadonlyMap<string, number>,
): string | undefined {
  const bare = bareModelId(catalogId);
  // A bare id shared by two provider rows is ambiguous even when only one of them
  // appears in the config: enrichment must not bleed across catalog twins.
  if ((catalogBareCounts?.get(bare) ?? 0) > 1) return undefined;
  const matches = new Set<string>();
  for (const ref of refs) {
    if (bareModelId(ref) === bare) matches.add(ref);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

function allConfigRefs(hints: ModelConfigHints): string[] {
  return [
    ...(hints.primary ? [hints.primary] : []),
    ...hints.fallbacks,
    ...hints.allowlisted,
  ];
}

function resolveCatalogRole(
  catalogId: string,
  hints: ModelConfigHints,
  catalogBareCounts: ReadonlyMap<string, number>,
  tags: readonly string[],
): GatewayModelInfo['role'] {
  if (hints.primary === catalogId) return 'primary';
  if (hints.fallbacks.includes(catalogId)) return 'fallback';
  if (tags.includes('default')) return 'primary';
  if (tags.includes('fallback') || tags.some((tag) => /^fallback#\d+$/.test(tag))) return 'fallback';

  const ref = uniqueBareMatch(catalogId, allConfigRefs(hints), catalogBareCounts);
  if (!ref) return 'allowed';
  if (hints.primary === ref) return 'primary';
  if (hints.fallbacks.includes(ref)) return 'fallback';
  return 'allowed';
}

function findConfigAlias(
  catalogId: string,
  hints: ModelConfigHints,
  catalogBareCounts: ReadonlyMap<string, number>,
): string | undefined {
  const exact = hints.aliases.get(catalogId);
  if (exact) return exact;

  // Ambiguity is judged against every configured ref and every catalog twin: a provider twin
  // without an alias must not inherit its sibling's alias.
  const ref = uniqueBareMatch(catalogId, allConfigRefs(hints), catalogBareCounts);
  return ref ? hints.aliases.get(ref) : undefined;
}

function configKnowsModel(
  catalogId: string,
  hints: ModelConfigHints,
  catalogBareCounts: ReadonlyMap<string, number>,
): boolean {
  if (hints.allowlisted.has(catalogId)) return true;
  const ref = uniqueBareMatch(catalogId, hints.allowlisted, catalogBareCounts);
  return ref !== undefined;
}

/** Canonicalise a gateway thinking-level list, dropping malformed placeholder entries. */
function normalizeCatalogThinkingLevels(raw: unknown): { id: string; label?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;

  const levels: { id: string; label?: string }[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let id: string | undefined;
    let label: string | undefined;
    if (typeof entry === 'string') {
      id = entry.trim();
    } else if (isRecord(entry) && typeof entry.id === 'string') {
      id = entry.id.trim();
      if (typeof entry.label === 'string' && entry.label.trim()) label = entry.label.trim();
    }
    if (!id || !THINKING_LEVEL_ID.test(id)) continue;
    const normalized = id.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    levels.push(label ? { id: normalized, label } : { id: normalized });
  }

  return levels.length > 0 ? levels : undefined;
}

/**
 * `models.list` rows carry the bare model id plus its provider (`gpt-6-luna` + `openai`),
 * while session APIs address models as `provider/model`. Normalise to the latter.
 */
function qualifyCatalogModel(provider: string, rawId: string): { id: string; provider: string; bareId: string } {
  const trimmedProvider = provider.trim();
  if (!trimmedProvider) {
    const [head, ...rest] = rawId.split('/');
    return rest.length > 0
      ? { id: rawId, provider: head, bareId: rest.join('/') }
      : { id: rawId, provider: 'unknown', bareId: rawId };
  }
  if (rawId.startsWith(`${trimmedProvider}/`)) {
    return { id: rawId, provider: trimmedProvider, bareId: rawId.slice(trimmedProvider.length + 1) };
  }
  return { id: `${trimmedProvider}/${rawId}`, provider: trimmedProvider, bareId: rawId };
}

/**
 * Names for the agent runtimes the gateway reports. Others are named from their id. A Map, so an
 * id such as `constructor` is an unknown runtime, not a property every object inherits.
 */
const RUNTIME_LABELS = new Map<string, string>([
  ['claude-cli', 'Claude Code'],
  ['codex', 'Codex'],
  ['copilot', 'GitHub Copilot'],
  ['muse', 'Muse'],
  ['acp-antigravity', 'Antigravity'],
]);

/** `opencode-go` -> `Opencode Go`: the plain reading of an id nobody has named. */
function titleCaseId(id: string): string {
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * The harness a person reads for a model. The built-in `openclaw` loop runs models from many
 * providers, so the provider is what tells those rows apart; every other runtime is one harness.
 */
function runtimeLabel(runtimeId: string, providerLabel: string): string {
  if (runtimeId === 'openclaw') return providerLabel;
  const known = RUNTIME_LABELS.get(runtimeId);
  if (known) return known;
  return titleCaseId(runtimeId.startsWith('acp-') ? runtimeId.slice(4) : runtimeId) || runtimeId;
}

export function buildCatalogFromModelsList(rows: unknown[], hints: ModelConfigHints): GatewayModelInfo[] {
  const models: GatewayModelInfo[] = [];
  const seen = new Set<string>();
  const catalogBareCounts = new Map<string, number>();
  for (const rawRow of rows) {
    if (!isRecord(rawRow) || typeof rawRow.id !== 'string') continue;
    const provider = typeof rawRow.provider === 'string' ? rawRow.provider : '';
    const { bareId } = qualifyCatalogModel(provider, rawRow.id.trim());
    catalogBareCounts.set(bareId, (catalogBareCounts.get(bareId) ?? 0) + 1);
  }

  for (const rawRow of rows) {
    if (!isRecord(rawRow)) continue;
    const row = rawRow as GatewayModelsListRow;
    // Unavailable rows are not selectable; skip them unless the gateway omits the flag.
    if (row.available === false) continue;

    const rawId = typeof row.id === 'string' ? row.id.trim() : '';
    if (!rawId) continue;

    const provider = typeof row.provider === 'string' ? row.provider : '';
    const { id, provider: resolvedProvider, bareId } = qualifyCatalogModel(provider, rawId);
    if (seen.has(id)) continue;
    seen.add(id);

    const tags = Array.isArray(row.tags)
      ? row.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
      : [];
    const role = resolveCatalogRole(id, hints, catalogBareCounts, tags);
    const alias = findConfigAlias(id, hints, catalogBareCounts)
      || (typeof row.alias === 'string' && row.alias.trim() ? row.alias.trim() : undefined);
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : undefined;
    const providerName = typeof row.providerName === 'string' && row.providerName.trim()
      ? row.providerName.trim()
      : undefined;
    const runtimeId = isRecord(row.agentRuntime) && typeof row.agentRuntime.id === 'string'
      ? row.agentRuntime.id.trim()
      : '';
    const runtime: GatewayModelRuntime | undefined = runtimeId
      ? { id: runtimeId, label: runtimeLabel(runtimeId, providerName || titleCaseId(resolvedProvider)) }
      : undefined;
    const thinkingLevels = normalizeCatalogThinkingLevels(row.thinkingLevels);
    const thinkingDefault = typeof row.thinkingDefault === 'string' && row.thinkingDefault.trim()
      ? row.thinkingDefault.trim().toLowerCase()
      : undefined;
    const configured = tags.includes('configured') || role !== 'allowed' || configKnowsModel(id, hints, catalogBareCounts);

    const label = alias || name || bareId;

    models.push({
      id,
      label,
      provider: resolvedProvider,
      ...(name && name !== label ? { name } : {}),
      ...(alias ? { alias } : {}),
      ...(providerName ? { providerName } : {}),
      ...(runtime ? { runtime } : {}),
      configured,
      role,
      ...(typeof row.available === 'boolean' ? { available: row.available } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(thinkingLevels ? { thinkingLevels } : {}),
      ...(thinkingDefault ? { thinkingDefault } : {}),
    });
  }

  return models;
}

/**
 * An OpenClaw agent id as the gateway normalizes it. Checked before it reaches `models.list`, which
 * answers an id it does not know with an error rather than an empty catalog.
 */
export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
