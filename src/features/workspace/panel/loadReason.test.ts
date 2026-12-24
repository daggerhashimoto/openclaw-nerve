import { describe, expect, it } from 'vitest';
import { loadReason } from './loadReason';

function named(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

describe('loadReason', () => {
  it.each([
    ['The gateway took longer than 10 seconds to answer.', 'The gateway took longer than 10 seconds to answer.'],
    ['gateway timeout after 10000ms', 'The gateway took longer than 10 seconds to answer.'],
    ['Request timed out after 30 seconds', 'The gateway took longer than 30 seconds to answer.'],
    ['timeout: 15000', 'The gateway took longer than 15 seconds to answer.'],
    ['Timeout', 'The gateway took too long to answer.'],
    ['Timed out', 'The gateway took too long to answer.'],
    ['Failed to fetch', 'Nerve did not answer.'],
    ['NetworkError when attempting to fetch resource.', 'Nerve did not answer.'],
    ['Not connected', 'Nerve was not connected to the gateway.'],
    ['HTTP 502', 'Nerve answered with an error, 502.'],
    ['Failed to fetch crons', 'The gateway answered with an error and gave no reason.'],
    ['', 'The gateway answered with an error and gave no reason.'],
    ['Error: missing scope: operator.read', 'Missing scope: operator.read.'],
    ['The store is locked by another process', 'The store is locked by another process.'],
  ])('reads "%s" as "%s"', (message, reason) => {
    expect(loadReason(message)).toBe(reason);
    expect(loadReason(new Error(message))).toBe(reason);
  });

  it('knows an aborted request for a slow one', () => {
    expect(loadReason(named('TimeoutError', 'signal timed out'))).toBe('The gateway took too long to answer.');
    expect(loadReason(named('AbortError', 'The operation was aborted.'))).toBe('The gateway took too long to answer.');
  });

  it('says that nothing is known when nothing is', () => {
    expect(loadReason(undefined)).toBe('The gateway answered with an error and gave no reason.');
  });
});
