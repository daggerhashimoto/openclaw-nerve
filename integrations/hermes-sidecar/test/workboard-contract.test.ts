import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/workboard-contract.json', import.meta.url), 'utf8'));
const script = fileURLToPath(new URL('../scripts/extract-workboard-contract.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function installation(scope = 'operator.read', wrapper = 'registerGatewayMethod(e,requestHandler,{scope:r})') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workboard-contract-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, 'dist/extensions/workboard'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'openclaw', version: fixture.version }));
  fs.writeFileSync(path.join(root, 'dist/build-info.json'), JSON.stringify({ commit: fixture.commit }));
  const quote = String.fromCharCode(96);
  const source = 'function registerWorkboardGatewayMethods() {};' + wrapper + ';const READ_SCOPE=' + quote + scope + quote + ';'
    + Object.values(fixture.methods as Record<string, { registration: string }>).map((entry) => entry.registration).join(';');
  fs.writeFileSync(path.join(root, 'dist/runtime-api-test.mjs'), source);
  fs.writeFileSync(path.join(root, 'dist/extensions/workboard/index.js'), fixture.events['plugin.workboard.changed'].registration);
  return { root, source, out: path.join(root, 'contract.json') };
}

function generate(root: string, out: string) {
  execFileSync(process.execPath, [script, root, out], { stdio: 'pipe' });
  return fs.readFileSync(out, 'utf8');
}

describe('canonical Workboard plugin contract', () => {
  it('extracts registrations and hashes deterministically without inventing core payload schemas', () => {
    const { root, source, out } = installation();
    const first = generate(root, out);
    expect(generate(root, out)).toBe(first);
    const generated = JSON.parse(first);
    expect(generated.methods).toEqual(fixture.methods);
    expect(generated.events).toEqual(fixture.events);
    expect(generated.sources[0].sha256).toBe(createHash('sha256').update(source).digest('hex'));
    expect(generated.definitions).toBeUndefined();
    expect(generated.commit).toMatch(/^[a-f0-9]{40}$/);
  });

  it('refuses a missing canonical scope instead of emitting an unchecked method', () => {
    const { root, out } = installation('changed.scope');
    expect(() => generate(root, out)).toThrow();
    expect(fs.existsSync(out)).toBe(false);
  });

  it('refuses a changed registration wrapper instead of assuming it forwards scopes', () => {
    const { root, out } = installation('operator.read', 'registerGatewayMethod(e,requestHandler)');
    expect(() => generate(root, out)).toThrow();
    expect(fs.existsSync(out)).toBe(false);
  });

  it('keeps plugin method inventory separate from the published core method inventory', () => {
    const names = JSON.parse(fs.readFileSync(new URL('./fixtures/protocol/method-names.json', import.meta.url), 'utf8'));
    const subset = JSON.parse(fs.readFileSync(new URL('./fixtures/protocol-subset.schema.json', import.meta.url), 'utf8'));
    for (const name of Object.keys(fixture.methods)) {
      expect(names.methods[name], name).toBeUndefined();
      expect(subset.methods[name], name).toBeUndefined();
    }
    expect(subset.methods['chat.predict']).toEqual({ since: '2026.10', scope: 'operator.write' });
    expect(fixture.sources.every((entry: { sha256: string }) => /^[a-f0-9]{64}$/.test(entry.sha256))).toBe(true);
  });
});
