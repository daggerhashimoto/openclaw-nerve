import { describe, expect, it } from 'vitest';
import { CONFIG_FILES, configPageId, readConfigPage, type ConfigPage } from './configFiles';

describe('the files of an agent', () => {
  it('are the seven the server knows, each once', () => {
    expect(CONFIG_FILES.map((file) => file.key).sort()).toEqual(['agents', 'chatPathLinks', 'heartbeat', 'identity', 'soul', 'tools', 'user']);
  });
});

describe('the page of a file', () => {
  it.each<ConfigPage>([
    { kind: 'file', key: 'soul', agentId: 'atlas' },
    { kind: 'edit', key: 'chatPathLinks', agentId: 'code-review@home' },
    { kind: 'skills', agentId: 'main' },
  ])('reads back what it was named: %o', (page) => {
    expect(readConfigPage(configPageId(page))).toEqual(page);
  });

  it.each([[null], [''], ['file:soul'], ['file:gone@atlas'], ['other:soul@atlas'], ['skills:soul@atlas'], ['file@atlas']])('names nothing: %s', (id) => {
    expect(readConfigPage(id)).toBeNull();
  });
});
