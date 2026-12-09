/**
 * Readers for request params. Each one checks the type and size of one field and throws an
 * INVALID_REQUEST MethodError naming the field when it is wrong.
 */
import { invalidRequest } from './frames.js';

type Params = Readonly<Record<string, unknown>>;

export function requiredString(params: Params, key: string, options: { maxLength?: number } = {}): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) throw invalidRequest(`${key} is required`);
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw invalidRequest(`${key} is longer than ${options.maxLength} characters`);
  }
  return value;
}

export function optionalString(params: Params, key: string, options: { maxLength?: number } = {}): string | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalidRequest(`${key} must be a string`);
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw invalidRequest(`${key} is longer than ${options.maxLength} characters`);
  }
  return value.length > 0 ? value : undefined;
}

export function optionalInteger(params: Params, key: string, options: { min?: number; max?: number } = {}): number | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw invalidRequest(`${key} must be an integer`);
  if (options.min !== undefined && value < options.min) throw invalidRequest(`${key} must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) throw invalidRequest(`${key} must be at most ${options.max}`);
  return value;
}

export function optionalBoolean(params: Params, key: string): boolean | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw invalidRequest(`${key} must be a boolean`);
  return value;
}
