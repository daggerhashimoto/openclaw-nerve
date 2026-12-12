/**
 * Model references, as sessions and models must agree on them.
 *
 * A model reference is the string Nerve shows and sends back: `<provider>/<model>`, for example
 * `opencode-go/deepseek-v4.1-flash`. `models.list` lists models that way; the sessions group takes one
 * from `sessions.patch` and sends it to Hermes split into separate `provider` and `model` fields,
 * on every run body (`/v1/runs` ignores a session's stored model lock) and in a model lock.
 * A lock created with the provider-prefixed form breaks Hermes' own session chat (every turn fails
 * with a "model lock runtime mismatch"), so the prefixed form never goes to Hermes as a model name.
 *
 * Only the first `/` separates: a model id may hold its own (`openrouter/anthropic/claude-x` is
 * provider `openrouter`, model `anthropic/claude-x`).
 */

export interface ModelRef {
  provider: string;
  model: string;
}

const PART = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/;

/** `<provider>/<model>`. */
export function formatModelRef(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`;
}

/** The provider and model of a reference, or null for anything that is not one. */
export function parseModelRef(text: unknown): ModelRef | null {
  if (typeof text !== 'string' || text.length > 256) return null;
  const slash = text.indexOf('/');
  if (slash <= 0 || slash === text.length - 1) return null;
  const provider = text.slice(0, slash);
  const model = text.slice(slash + 1);
  if (!PART.test(provider) || !MODEL.test(model) || model.endsWith('/')) return null;
  return { provider, model };
}
