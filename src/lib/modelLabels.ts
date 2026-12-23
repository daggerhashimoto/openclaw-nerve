/**
 * What a model reads as in every Nerve model picker: `<Harness> - <Model name>`, with the alias
 * as a hint after it (`Claude Code - Claude Opus 5.5 (opus)`).
 *
 * The harness is what runs the model, and it is what tells apart one model that two harnesses both
 * offer (Claude Haiku 5.5 through Claude Code, and through OpenCode Go on the built-in loop). The
 * server names it in `runtime.label`: the gateway's agent runtime, or the provider when the
 * runtime is the built-in `openclaw` loop. A catalog that does not carry a runtime (a gateway
 * without `models.list`, or the config fallback) falls back to the provider.
 *
 * This text is only for reading. A model's `label` is what session models are matched against
 * (`useModelEffort`), and its `id` is what is sent to the gateway; neither comes from here.
 */

/** The parts of a catalog row (`/api/gateway/models`) that name a model for a person. */
export interface ModelLabelSource {
  id: string;
  /** The alias, else the gateway's name, else the bare id. What session models are matched against. */
  label: string;
  provider?: string;
  /** The gateway's display name, which `label` hides behind an alias. */
  name?: string;
  alias?: string;
  providerName?: string;
  runtime?: { id: string; label: string };
}

export interface ModelDisplay {
  /** What runs the model; null when nothing says (a model that is not in the catalog). */
  harness: string | null;
  /** The model's own name, without the harness or the alias. */
  name: string;
  /** The alias when it says something the name does not. */
  alias: string | null;
  /** `<Harness> - <Name>`, or just the name when there is no harness. For a closed select. */
  short: string;
  /** `short` plus the alias hint. For the list. */
  full: string;
}

function titleCaseId(id: string): string {
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function harnessOf(model: ModelLabelSource): string | null {
  const runtime = model.runtime?.label?.trim();
  if (runtime) return runtime;
  const providerName = model.providerName?.trim();
  if (providerName) return providerName;
  const provider = model.provider?.trim();
  if (!provider || provider === 'unknown') return null;
  return titleCaseId(provider) || null;
}

/** Name a model the way every picker does. */
export function modelDisplay(model: ModelLabelSource): ModelDisplay {
  const harness = harnessOf(model);
  const name = model.name?.trim() || model.label;
  const alias = model.alias?.trim();
  const aliasHint = alias && alias.toLowerCase() !== name.toLowerCase() ? alias : null;
  const short = harness ? `${harness} - ${name}` : name;
  return {
    harness,
    name,
    alias: aliasHint,
    short,
    full: aliasHint ? `${short} (${aliasHint})` : short,
  };
}

/** A model that is not in the catalog (a job's saved model, say), as far as its `provider/model` ref says. */
export function modelRefSource(ref: string): ModelLabelSource {
  const slash = ref.indexOf('/');
  return {
    id: ref,
    label: slash >= 0 ? ref.slice(slash + 1) : ref,
    provider: slash > 0 ? ref.slice(0, slash) : undefined,
  };
}

/** Name a model that is not in the catalog from its `provider/model` ref alone. */
export function modelRefDisplay(ref: string): ModelDisplay {
  return modelDisplay(modelRefSource(ref));
}

/**
 * The list text of every model, by id. Two rows that would read the same (the same harness and
 * name from two providers) get their id after the text, so no two options are alike.
 *
 * `reserved` is the text of the options a picker adds beside the models (the inherited primary,
 * a default): a model that would read like one of them gets its id too, and the option keeps its
 * text.
 */
export function modelOptionLabels(
  models: readonly ModelLabelSource[],
  reserved: readonly string[] = [],
): Map<string, string> {
  const displays = models.map((model) => ({ id: model.id, text: modelDisplay(model).full }));
  const counts = new Map<string, number>();
  for (const text of reserved) counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const { text } of displays) counts.set(text, (counts.get(text) ?? 0) + 1);

  const labels = new Map<string, string>();
  for (const { id, text } of displays) {
    labels.set(id, (counts.get(text) ?? 0) > 1 ? `${text} [${id}]` : text);
  }
  return labels;
}

/** Names whose letters a plain title case gets wrong. */
const MODEL_WORDS: Record<string, string> = { gpt: 'GPT', glm: 'GLM', deepseek: 'DeepSeek', openai: 'OpenAI', oss: 'OSS' };

/** `claude-sonnet-5-5` as people say it: Claude Sonnet 5.5. A date at the end is left out. */
function nameFromId(id: string): string {
  const words: string[] = [];
  for (const part of id.replace(/@.*$/, '').replace(/-\d{8}$/, '').split(/[-_\s]+/).filter(Boolean)) {
    const last = words.at(-1);
    if (/^\d{1,2}$/.test(part) && last && /^\d{1,2}$/.test(last)) words[words.length - 1] = `${last}.${part}`;
    else words.push(MODEL_WORDS[part.toLowerCase()] ?? part.charAt(0).toUpperCase() + part.slice(1));
  }
  return words.join(' ').replace(/\b(GPT|GLM) (?=\d)/, '$1-');
}

/**
 * A model in as few words as tell it apart, for a row that has little room: "Sonnet 5.5". The
 * catalog's own name when it is known, else what the id says. Claude's models go by their own names.
 */
export function shortModelName(ref: string, known?: Pick<ModelLabelSource, 'name'>): string {
  const name = known?.name?.trim() || nameFromId(ref.slice(ref.lastIndexOf('/') + 1));
  return name.replace(/^Claude (?=\S)/, '');
}
