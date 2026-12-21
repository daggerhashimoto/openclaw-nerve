/**
 * A model ref's account pin: the `@provider:profile` suffix that ties a model to one inference
 * account (`anthropic/claude-opus-5-5@anthropic:default`).
 *
 * The gateway catalog strips these suffixes, so a picker that sends a catalog id back would drop
 * the account a job was deliberately pinned to. These helpers keep the pin when another model from
 * the same provider is picked, and refuse a pick that the pinned account cannot serve.
 */

/** A model ref split into the bare `provider/model` and the account pin, when it has one. */
export interface SplitModelRef {
  model: string;
  pin: string | null;
}

/** A profile ref reads `provider:profile`; profile ids may themselves contain `@`. */
const PROFILE_REF = /^[A-Za-z0-9][\w.-]*:\S/;

/**
 * Split `<provider>/<model>@<provider>:<profile>` at the `@` that starts the profile pin.
 * Every `@` is considered, because a profile id can contain one (`anthropic:kim@example.com`)
 * and so can a model id; only a suffix that reads as `provider:profile` is a pin.
 */
export function splitModelPin(ref: string | null | undefined): SplitModelRef {
  const value = String(ref ?? '');
  for (let i = value.indexOf('@'); i > 0; i = value.indexOf('@', i + 1)) {
    const rest = value.slice(i + 1);
    if (PROFILE_REF.test(rest)) return { model: value.slice(0, i), pin: rest };
  }
  return { model: value, pin: null };
}

/**
 * Carry `currentRef`'s account pin onto `nextRef`, or refuse a model the pinned account cannot
 * serve. An empty `nextRef` is the picker's Default model: it clears the model and the pin.
 *
 * `subject` is the job id, used in the message and in the CLI hint that changes the account
 * deliberately.
 */
export function carryModelPin(
  currentRef: string | null | undefined,
  nextRef: string | null | undefined,
  subject: string,
): { model: string } | { error: string } {
  const next = splitModelPin(nextRef);
  if (next.pin) {
    return { error: 'Pick a model without an @account suffix; an existing account pin is kept automatically.' };
  }
  if (!next.model) return { model: '' };

  const saved = splitModelPin(currentRef);
  if (!saved.pin) return { model: next.model };
  if (next.model === saved.model) return { model: `${next.model}@${saved.pin}` };

  const pinProvider = saved.pin.slice(0, saved.pin.indexOf(':'));
  const slash = next.model.indexOf('/');
  const modelProvider = slash > 0 ? next.model.slice(0, slash) : null;
  if (modelProvider !== pinProvider) {
    return {
      error: `Job ${subject} is pinned to the account "${saved.pin}", which serves only ${pinProvider} models; `
        + `${next.model} is from ${modelProvider ?? 'an unknown provider'}. Pick a ${pinProvider} model here, `
        + `or change the account deliberately with \`openclaw automations edit ${subject} --model ${next.model}@<profileId>\`.`,
    };
  }

  return { model: `${next.model}@${saved.pin}` };
}
