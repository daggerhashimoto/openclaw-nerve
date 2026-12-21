import { describe, expect, it } from 'vitest';
import { carryModelPin, splitModelPin } from './modelRef';

describe('splitModelPin', () => {
  it('splits a provider/model ref at its account pin', () => {
    expect(splitModelPin('anthropic/claude-haiku-5-5@anthropic:default')).toEqual({
      model: 'anthropic/claude-haiku-5-5',
      pin: 'anthropic:default',
    });
  });

  it('returns a model without a pin whole', () => {
    expect(splitModelPin('anthropic/claude-haiku-5-5')).toEqual({
      model: 'anthropic/claude-haiku-5-5',
      pin: null,
    });
    expect(splitModelPin('')).toEqual({ model: '', pin: null });
  });

  it('keeps an @ inside the profile id', () => {
    expect(splitModelPin('anthropic/claude-haiku-5-5@anthropic:kim@example.com')).toEqual({
      model: 'anthropic/claude-haiku-5-5',
      pin: 'anthropic:kim@example.com',
    });
  });

  it('finds a pin that follows an @ in the model id', () => {
    expect(splitModelPin('vendor/model@2@anthropic:default')).toEqual({
      model: 'vendor/model@2',
      pin: 'anthropic:default',
    });
  });
});

describe('carryModelPin', () => {
  it('keeps the pin when the next model is from the same provider', () => {
    expect(carryModelPin('anthropic/claude-haiku-5-5@anthropic:default', 'anthropic/claude-opus-5-5', 'job-1'))
      .toEqual({ model: 'anthropic/claude-opus-5-5@anthropic:default' });
  });

  it('leaves the next model alone when the current one has no pin', () => {
    expect(carryModelPin('anthropic/claude-haiku-5-5', 'anthropic/claude-opus-5-5', 'job-1'))
      .toEqual({ model: 'anthropic/claude-opus-5-5' });
    expect(carryModelPin('', 'openai/gpt-6-luna', 'job-1'))
      .toEqual({ model: 'openai/gpt-6-luna' });
  });

  it('clears the pin when the operator picks the default model', () => {
    expect(carryModelPin('anthropic/claude-haiku-5-5@anthropic:default', '', 'job-1'))
      .toEqual({ model: '' });
  });

  it('round-trips the exact pinned ref when the model does not change', () => {
    const ref = 'anthropic/claude-haiku-5-5@anthropic:kim@example.com';
    expect(carryModelPin(ref, splitModelPin(ref).model, 'job-1')).toEqual({ model: ref });
  });

  it('refuses a model from another provider, naming the pin, both providers and the CLI escape hatch', () => {
    const result = carryModelPin('anthropic/claude-haiku-5-5@anthropic:default', 'openai/gpt-6-luna', 'job-1');
    const error = 'error' in result ? result.error : '';

    expect(error).toContain('Job job-1 is pinned to the account "anthropic:default"');
    expect(error).toContain('serves only anthropic models');
    expect(error).toContain('openai/gpt-6-luna is from openai');
    expect(error).toContain('openclaw automations edit job-1 --model openai/gpt-6-luna@<profileId>');
  });

  it('refuses a next ref that names its own account', () => {
    const result = carryModelPin('anthropic/claude-haiku-5-5@anthropic:default', 'openai/gpt-6-luna@openai:work', 'job-1');

    expect(result).toHaveProperty('error');
  });

  it('keeps an unchanged bare model id pinned to an account, so unrelated edits can be saved', () => {
    expect(carryModelPin('claude-opus-4@anthropic:default', 'claude-opus-4', 'job-1'))
      .toEqual({ model: 'claude-opus-4@anthropic:default' });
  });

  it('still refuses switching a bare pinned id to a model of unknown provider', () => {
    expect(carryModelPin('claude-opus-4@anthropic:default', 'gpt-6-luna', 'job-1')).toHaveProperty('error');
  });
});
