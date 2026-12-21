/** Tests for the gateway routes (models, session-info, session-patch). */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';

let execFileImpl: (...args: unknown[]) => void;
let readFileImpl: (...args: unknown[]) => Promise<string>;
let invokeGatewayImpl: (tool: string, args: Record<string, unknown>) => unknown;
let gatewayRpcImpl: (method: string, params: Record<string, unknown>) => unknown;

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const mock = { ...actual, execFile: (...args: unknown[]) => execFileImpl(...args) };
  return { ...mock, default: mock };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const mock = { ...actual, readFile: (...args: unknown[]) => readFileImpl(...args) };
  return { ...mock, default: mock };
});

const configMock = vi.hoisted(() => ({
  auth: false,
  port: 3000,
  host: '127.0.0.1',
  sslPort: 3443,
  gatewayUrl: 'http://localhost:3100',
  gatewayToken: 'test-token',
}));

vi.mock('../lib/config.js', () => ({
  config: configMock,
  SESSION_COOKIE_NAME: 'nerve_session_3000',
}));

vi.mock('../middleware/rate-limit.js', () => ({
  rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
  rateLimitRestart: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
}));

vi.mock('../lib/openclaw-bin.js', () => ({
  resolveOpenclawBin: () => '/usr/bin/openclaw',
}));

vi.mock('../lib/gateway-client.js', () => ({
  invokeGatewayTool: vi.fn(async (tool: string, args: Record<string, unknown>) => invokeGatewayImpl(tool, args)),
}));

vi.mock('../lib/gateway-rpc.js', () => ({
  gatewayRpcCall: vi.fn(async (method: string, params: Record<string, unknown>) => gatewayRpcImpl(method, params)),
}));

const socketMock = vi.hoisted(() => ({
  connectOk: false as boolean,
  lastConnect: null as { port: number; host: string } | null,
}));

vi.mock('node:net', () => {
  class MockSocket {
    private handlers: Record<string, (() => void)[]> = {};
    setTimeout() { return this; }
    connect(port: number, host: string, cb: () => void) {
      socketMock.lastConnect = { port, host };
      queueMicrotask(() => {
        if (socketMock.connectOk) { cb(); }
        else { this.emit('error'); }
      });
      return this;
    }
    on(event: string, handler: () => void) {
      (this.handlers[event] ??= []).push(handler);
      return this;
    }
    end() {}
    destroy() {}
    private emit(event: string) {
      for (const h of this.handlers[event] ?? []) h();
    }
  }
  return { Socket: MockSocket, default: { Socket: MockSocket } };
});

const OPENCLAW_CONFIG = {
  agents: {
    defaults: {
      model: {
        primary: 'zai/glm-4.7',
        fallbacks: [
          'openrouter/xiaomi/mimo-v2-pro',
          'zai/glm-4.5',
          'ollama/qwen2.5:7b-instruct-q5_K_M',
        ],
      },
      models: {
        'zai/glm-4.7': { alias: 'glm-4.7' },
        'openrouter/xiaomi/mimo-v2-pro': { alias: 'mimo-v2-pro' },
        'zai/glm-4.5': { alias: 'glm-4.5' },
        'ollama/qwen2.5:7b-instruct-q5_K_M': { alias: 'qwen-local' },
      },
    },
  },
};

import gatewayRoutes, { resolveGatewayProbeTarget } from './gateway.js';
import { setGatewayMethodProbe } from '../lib/gateway-support.js';

function buildApp() {
  const app = new Hono();
  app.route('/', gatewayRoutes);
  return app;
}

describe('gateway routes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.OPENCLAW_CONFIG_PATH;
  });

  function setDefaults() {
    execFileImpl = (_bin: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      (cb as (err: null, stdout: string) => void)(null, '');
    };
    readFileImpl = async () => JSON.stringify(OPENCLAW_CONFIG);
    invokeGatewayImpl = () => ({});
    // Most tests exercise the config fallback: pretend the gateway predates models.list.
    gatewayRpcImpl = () => { throw new Error('Unknown method: models.list'); };
  }

  describe('GET /api/gateway/models', () => {
    it('returns the configured primary model', async () => {
      setDefaults();
      process.env.OPENCLAW_CONFIG_PATH = '/tmp/openclaw.json';
      readFileImpl = async (path: unknown) => {
        expect(path).toBe('/tmp/openclaw.json');
        return JSON.stringify({
          agents: {
            defaults: {
              model: {
                primary: 'zai/glm-4.7',
              },
            },
          },
        });
      };

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'zai/glm-4.7',
            label: 'glm-4.7',
            provider: 'zai',
            configured: true,
            role: 'primary',
          },
        ],
        error: null,
        source: 'config',
      });
    });

    it('returns primary plus fallbacks in declared order', async () => {
      setDefaults();
      readFileImpl = async () => JSON.stringify({
        agents: {
          defaults: {
            model: {
              primary: 'zai/glm-4.7',
              fallbacks: [
                'openrouter/xiaomi/mimo-v2-pro',
                'zai/glm-4.5',
              ],
            },
            models: {
              'zai/glm-4.7': { alias: 'glm-4.7' },
              'openrouter/xiaomi/mimo-v2-pro': { alias: 'mimo-v2-pro' },
              'zai/glm-4.5': { alias: 'glm-4.5' },
            },
          },
        },
      });

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'zai/glm-4.7',
            label: 'glm-4.7',
            provider: 'zai',
            alias: 'glm-4.7',
            configured: true,
            role: 'primary',
          },
          {
            id: 'openrouter/xiaomi/mimo-v2-pro',
            label: 'mimo-v2-pro',
            provider: 'openrouter',
            alias: 'mimo-v2-pro',
            configured: true,
            role: 'fallback',
          },
          {
            id: 'zai/glm-4.5',
            label: 'glm-4.5',
            provider: 'zai',
            alias: 'glm-4.5',
            configured: true,
            role: 'fallback',
          },
        ],
        error: null,
        source: 'config',
      });
    });

    it('includes remaining allowlist entries after primary and fallbacks', async () => {
      setDefaults();
      readFileImpl = async () => JSON.stringify({
        agents: {
          defaults: {
            model: {
              primary: 'zai/glm-4.7',
              fallbacks: [
                'openrouter/xiaomi/mimo-v2-pro',
                'zai/glm-4.5',
                'ollama/qwen2.5:7b-instruct-q5_K_M',
              ],
            },
            models: {
              'zai/glm-4.7': { alias: 'glm-4.7' },
              'openrouter/xiaomi/mimo-v2-pro': { alias: 'mimo-v2-pro' },
              'zai/glm-4.5': { alias: 'glm-4.5' },
              'ollama/qwen2.5:7b-instruct-q5_K_M': { alias: 'qwen-local' },
              'anthropic/claude-sonnet-4': { alias: 'claude-sonnet-4' },
              'openai/gpt-4o-mini': { alias: 'gpt-4o-mini' },
            },
          },
        },
      });

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'zai/glm-4.7',
            label: 'glm-4.7',
            provider: 'zai',
            alias: 'glm-4.7',
            configured: true,
            role: 'primary',
          },
          {
            id: 'openrouter/xiaomi/mimo-v2-pro',
            label: 'mimo-v2-pro',
            provider: 'openrouter',
            alias: 'mimo-v2-pro',
            configured: true,
            role: 'fallback',
          },
          {
            id: 'zai/glm-4.5',
            label: 'glm-4.5',
            provider: 'zai',
            alias: 'glm-4.5',
            configured: true,
            role: 'fallback',
          },
          {
            id: 'ollama/qwen2.5:7b-instruct-q5_K_M',
            label: 'qwen-local',
            provider: 'ollama',
            alias: 'qwen-local',
            configured: true,
            role: 'fallback',
          },
          {
            id: 'anthropic/claude-sonnet-4',
            label: 'claude-sonnet-4',
            provider: 'anthropic',
            alias: 'claude-sonnet-4',
            configured: true,
            role: 'allowed',
          },
          {
            id: 'openai/gpt-4o-mini',
            label: 'gpt-4o-mini',
            provider: 'openai',
            alias: 'gpt-4o-mini',
            configured: true,
            role: 'allowed',
          },
        ],
        error: null,
        source: 'config',
      });
    });

    it('dedupes repeated model refs while preserving stable role order', async () => {
      setDefaults();
      readFileImpl = async () => JSON.stringify({
        agents: {
          defaults: {
            model: {
              primary: 'zai/glm-4.7',
              fallbacks: [
                'zai/glm-4.7',
                'openrouter/xiaomi/mimo-v2-pro',
                'openrouter/xiaomi/mimo-v2-pro',
              ],
            },
            models: {
              'zai/glm-4.7': { alias: 'glm-4.7' },
              'openrouter/xiaomi/mimo-v2-pro': { alias: 'mimo-v2-pro' },
              'anthropic/claude-sonnet-4': { alias: 'claude-sonnet-4' },
            },
          },
        },
      });

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'zai/glm-4.7',
            label: 'glm-4.7',
            provider: 'zai',
            alias: 'glm-4.7',
            configured: true,
            role: 'primary',
          },
          {
            id: 'openrouter/xiaomi/mimo-v2-pro',
            label: 'mimo-v2-pro',
            provider: 'openrouter',
            alias: 'mimo-v2-pro',
            configured: true,
            role: 'fallback',
          },
          {
            id: 'anthropic/claude-sonnet-4',
            label: 'claude-sonnet-4',
            provider: 'anthropic',
            alias: 'claude-sonnet-4',
            configured: true,
            role: 'allowed',
          },
        ],
        error: null,
        source: 'config',
      });
    });

    it('lists every model from the gateway models.list catalog with per-model effort levels', async () => {
      setDefaults();
      process.env.OPENCLAW_CONFIG_PATH = '/tmp/openclaw.json';
      readFileImpl = async () => JSON.stringify({
        agents: {
          defaults: {
            model: {
              primary: 'openai/gpt-6-luna',
              // Auth-profile suffixes on config refs must not break role matching.
              fallbacks: ['opencode-go/jev-1.14@opencode-go:apikey'],
            },
            models: {
              'openai/gpt-6-luna': {},
              'opencode-go/jev-1.14': { alias: 'jev' },
            },
          },
        },
      });
      gatewayRpcImpl = (method, params) => {
        expect(method).toBe('models.list');
        expect(params).toEqual({ includeDetails: true });
        return {
          models: [
            {
              id: 'gpt-6-luna',
              name: 'GPT-6-Luna',
              provider: 'openai',
              available: true,
              tags: ['default', 'configured'],
              thinkingLevels: [
                { id: 'low', label: 'low' },
                { id: 'medium', label: 'medium' },
                { id: 'high', label: 'high' },
              ],
              thinkingDefault: 'medium',
            },
            {
              id: 'jev-1.14',
              name: 'Jev 1.14',
              provider: 'opencode-go',
              available: true,
              thinkingLevels: [
                { id: 'off', label: 'off' },
                { id: 'ultra', label: 'ultra' },
              ],
              thinkingDefault: 'off',
            },
            {
              id: 'kimi-k3',
              name: 'Kimi K3',
              provider: 'opencode-go',
              available: true,
              thinkingLevels: [{ id: 'off' }, { id: 'max' }, { id: 'ultra' }],
              thinkingDefault: 'off',
            },
            {
              id: 'ghost-model',
              name: 'Ghost',
              provider: 'openai',
              available: false,
            },
          ],
        };
      };

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'openai/gpt-6-luna',
            label: 'GPT-6-Luna',
            provider: 'openai',
            configured: true,
            role: 'primary',
            available: true,
            tags: ['default', 'configured'],
            thinkingLevels: [
              { id: 'low', label: 'low' },
              { id: 'medium', label: 'medium' },
              { id: 'high', label: 'high' },
            ],
            thinkingDefault: 'medium',
          },
          {
            id: 'opencode-go/jev-1.14',
            label: 'jev',
            provider: 'opencode-go',
            name: 'Jev 1.14',
            alias: 'jev',
            configured: true,
            role: 'fallback',
            available: true,
            thinkingLevels: [
              { id: 'off', label: 'off' },
              { id: 'ultra', label: 'ultra' },
            ],
            thinkingDefault: 'off',
          },
          {
            id: 'opencode-go/kimi-k3',
            label: 'Kimi K3',
            provider: 'opencode-go',
            configured: false,
            role: 'allowed',
            available: true,
            thinkingLevels: [
              { id: 'off' },
              { id: 'max' },
              { id: 'ultra' },
            ],
            thinkingDefault: 'off',
          },
        ],
        error: null,
        source: 'gateway',
      });
    });

    it('does not bleed aliases or roles across provider twins', async () => {
      setDefaults();
      process.env.OPENCLAW_CONFIG_PATH = '/tmp/openclaw.json';
      readFileImpl = async () => JSON.stringify({
        agents: {
          defaults: {
            model: { primary: 'opencode-go/glm-5' },
            models: { 'opencode-go/glm-5': { alias: 'glm' } },
          },
        },
      });
      gatewayRpcImpl = () => ({
        models: [
          { id: 'glm-5', name: 'GLM 5', provider: 'openai', available: true },
          { id: 'glm-5', name: 'GLM 5', provider: 'opencode-go', available: true },
          { id: 'solo', name: 'Solo', provider: 'openai', available: true, tags: ['default'] },
        ],
      });

      const app = buildApp();
      const json = await (await app.request('/api/gateway/models')).json() as {
        models: Array<{ id: string; label: string; alias?: string; configured: boolean; role: string }>;
      };

      expect(json.models).toEqual([
        { id: 'openai/glm-5', label: 'GLM 5', provider: 'openai', configured: false, role: 'allowed', available: true },
        { id: 'opencode-go/glm-5', label: 'glm', provider: 'opencode-go', name: 'GLM 5', alias: 'glm', configured: true, role: 'primary', available: true },
        { id: 'openai/solo', label: 'Solo', provider: 'openai', configured: true, role: 'primary', available: true, tags: ['default'] },
      ]);
    });

    describe('catalog of one agent', () => {
      // The gateway finds native-agent models (Antigravity's) per agent, and only for an agent whose
      // catalog it is asked for, so the picker asks for the open room's agent.
      const neonRow = { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'acp-antigravity', agentRuntime: { id: 'acp-antigravity', source: 'implicit' }, available: true };

      it('asks models.list for the agent named in the query', async () => {
        setDefaults();
        const calls: Array<Record<string, unknown>> = [];
        gatewayRpcImpl = (method, params) => {
          expect(method).toBe('models.list');
          calls.push(params);
          return { models: [neonRow] };
        };

        const res = await buildApp().request('/api/gateway/models?agentId=linus');
        expect(res.status).toBe(200);
        const json = await res.json() as { models: Array<{ id: string }>; source: string };
        expect(calls).toEqual([{ includeDetails: true, agentId: 'linus' }]);
        expect(json.source).toBe('gateway');
        expect(json.models.map((m) => m.id)).toEqual(['acp-antigravity/gemini-4-neon']);
      });

      it('asks for the gateway\'s default agent without one', async () => {
        setDefaults();
        const calls: Array<Record<string, unknown>> = [];
        gatewayRpcImpl = (_method, params) => {
          calls.push(params);
          return { models: [neonRow] };
        };

        await buildApp().request('/api/gateway/models?agentId=');
        expect(calls).toEqual([{ includeDetails: true }]);
      });

      it('refuses an agent id the gateway could not have, without asking it', async () => {
        setDefaults();
        const rpc = vi.fn();
        gatewayRpcImpl = rpc;

        const res = await buildApp().request(`/api/gateway/models?agentId=${encodeURIComponent('../main')}`);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ models: [], error: 'Invalid agentId', source: 'gateway' });
        expect(rpc).not.toHaveBeenCalled();
      });
    });

    describe('harness of each catalog row', () => {
      const runtime = (id: string) => ({ id, cloudPlacementSupported: false, source: 'model' });

      async function fetchCatalog(rows: unknown[]) {
        setDefaults();
        process.env.OPENCLAW_CONFIG_PATH = '/tmp/openclaw.json';
        readFileImpl = async () => JSON.stringify({
          agents: {
            defaults: {
              model: { primary: 'anthropic/claude-haiku-5-5' },
              models: {
                'anthropic/claude-haiku-5-5': { alias: 'haiku' },
                'opencode-go/gpt-6-luna': { alias: 'go-gpt-6-luna' },
              },
            },
          },
        });
        gatewayRpcImpl = () => ({ models: rows });
        const json = await (await buildApp().request('/api/gateway/models')).json() as {
          models: Array<{
            id: string; label: string; name?: string; alias?: string; providerName?: string;
            runtime?: { id: string; label: string };
          }>;
        };
        return json.models;
      }

      it('tells the same model on two harnesses apart with each row\'s runtime', async () => {
        const models = await fetchCatalog([
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'anthropic', providerName: 'Anthropic', agentRuntime: runtime('claude-cli'), available: true },
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'opencode-go', providerName: 'OpenCode Go', agentRuntime: runtime('openclaw'), available: true },
          { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', providerName: 'OpenAI', agentRuntime: runtime('codex'), available: true },
          { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', providerName: 'OpenCode Go', agentRuntime: runtime('openclaw'), available: true },
        ]);

        expect(models.map((m) => [m.id, m.runtime])).toEqual([
          ['anthropic/claude-haiku-5-5', { id: 'claude-cli', label: 'Claude Code' }],
          ['opencode-go/claude-haiku-5-5', { id: 'openclaw', label: 'OpenCode Go' }],
          ['openai/gpt-6-luna', { id: 'codex', label: 'Codex' }],
          ['opencode-go/gpt-6-luna', { id: 'openclaw', label: 'OpenCode Go' }],
        ]);
      });

      it('names Antigravity models by their ACP runtime, not the built-in loop', async () => {
        const models = await fetchCatalog([
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'acp-antigravity', agentRuntime: runtime('acp-antigravity'), available: true },
          { id: 'gemini-4-argon', name: 'Gemini 4 Argon', provider: 'opencode-go', providerName: 'OpenCode Go', agentRuntime: runtime('openclaw'), available: true },
        ]);

        expect(models.map((m) => [m.id, m.runtime?.label])).toEqual([
          ['acp-antigravity/gemini-4-neon', 'Antigravity'],
          ['opencode-go/gemini-4-argon', 'OpenCode Go'],
        ]);
      });

      it('keeps the label that session models are matched by, and sends the name an alias hides', async () => {
        const models = await fetchCatalog([
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'anthropic', providerName: 'Anthropic', alias: 'haiku', agentRuntime: runtime('claude-cli'), available: true },
          { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', providerName: 'OpenCode Go', agentRuntime: runtime('openclaw'), available: true },
        ]);

        expect(models[0]).toMatchObject({ label: 'haiku', alias: 'haiku', name: 'Claude Haiku 5.5', providerName: 'Anthropic' });
        // The config alias is found for the model the gateway has no alias for, too.
        expect(models[1]).toMatchObject({ label: 'go-gpt-6-luna', alias: 'go-gpt-6-luna', name: 'GPT-6 Luna' });
      });

      it('names a runtime it does not know from its id, and the built-in loop from the provider id when the row has no provider name', async () => {
        const models = await fetchCatalog([
          { id: 'a', name: 'A', provider: 'opencode-go', agentRuntime: runtime('openclaw'), available: true },
          { id: 'b', name: 'B', provider: 'acp-gemini-cli', agentRuntime: runtime('acp-gemini-cli'), available: true },
          { id: 'c', name: 'C', provider: 'x', agentRuntime: runtime('some_new_harness'), available: true },
        ]);

        expect(models.map((m) => m.runtime?.label)).toEqual(['Opencode Go', 'Gemini Cli', 'Some New Harness']);
      });

      it('does not take a runtime name from what every object inherits', async () => {
        const models = await fetchCatalog([
          { id: 'a', name: 'A', provider: 'x', agentRuntime: runtime('constructor'), available: true },
          { id: 'b', name: 'B', provider: 'x', agentRuntime: runtime('toString'), available: true },
          { id: 'c', name: 'C', provider: 'x', agentRuntime: runtime('__proto__'), available: true },
          { id: 'd', name: 'D', provider: 'x', agentRuntime: runtime('codex'), available: true },
        ]);

        expect(models.map((m) => m.runtime)).toEqual([
          { id: 'constructor', label: 'Constructor' },
          { id: 'toString', label: 'ToString' },
          { id: '__proto__', label: 'Proto' },
          { id: 'codex', label: 'Codex' },
        ]);
      });

      it('leaves the runtime out when the gateway does not report one', async () => {
        const models = await fetchCatalog([
          { id: 'solo', name: 'Solo', provider: 'openai', available: true },
          { id: 'blank', name: 'Blank', provider: 'openai', agentRuntime: { id: '  ' }, available: true },
        ]);

        expect(models.every((m) => m.runtime === undefined)).toBe(true);
      });
    });

    it('returns the gateway catalog even when the OpenClaw config is unreadable', async () => {
      setDefaults();
      readFileImpl = async () => {
        throw new Error('ENOENT: no such file or directory');
      };
      gatewayRpcImpl = () => ({
        models: [
          { id: 'gpt-6-luna', name: 'GPT-6-Luna', provider: 'openai', available: true },
        ],
      });

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'openai/gpt-6-luna',
            label: 'GPT-6-Luna',
            provider: 'openai',
            configured: false,
            role: 'allowed',
            available: true,
          },
        ],
        error: null,
        source: 'gateway',
      });
    });

    it('falls back to the config catalog when models.list fails on an older gateway', async () => {
      setDefaults();
      gatewayRpcImpl = () => {
        throw new Error('Unknown method: models.list');
      };

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { models: Array<{ id: string }>; error: unknown; source: string };
      expect(json.source).toBe('config');
      expect(json.error).toBeNull();
      expect(json.models.map((model) => model.id)).toEqual([
        'zai/glm-4.7',
        'openrouter/xiaomi/mimo-v2-pro',
        'zai/glm-4.5',
        'ollama/qwen2.5:7b-instruct-q5_K_M',
      ]);
    });

    it('falls back to the config catalog when models.list returns no models', async () => {
      setDefaults();
      gatewayRpcImpl = () => ({ models: [] });

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { models: Array<{ id: string }>; source: string };
      expect(json.source).toBe('config');
      expect(json.models[0]?.id).toBe('zai/glm-4.7');
    });

    it('returns an explicit error when the config has no configured models', async () => {
      setDefaults();
      readFileImpl = async () => JSON.stringify({
        agents: {
          defaults: {},
        },
      });

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [],
        error: 'No models configured in OpenClaw config.',
        source: 'config',
      });
    });

    it('returns configured models when the OpenClaw config uses JSON5 syntax', async () => {
      setDefaults();
      readFileImpl = async () => `
        {
          // OpenClaw config often includes comments and trailing commas
          agents: {
            defaults: {
              model: {
                primary: 'zai/glm-4.7',
                fallbacks: [
                  'openrouter/xiaomi/mimo-v2-pro',
                ],
              },
              models: {
                'zai/glm-4.7': { alias: 'glm-4.7' },
                'openrouter/xiaomi/mimo-v2-pro': { alias: 'mimo-v2-pro' },
              },
            },
          },
        }
      `;

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [
          {
            id: 'zai/glm-4.7',
            label: 'glm-4.7',
            provider: 'zai',
            alias: 'glm-4.7',
            configured: true,
            role: 'primary',
          },
          {
            id: 'openrouter/xiaomi/mimo-v2-pro',
            label: 'mimo-v2-pro',
            provider: 'openrouter',
            alias: 'mimo-v2-pro',
            configured: true,
            role: 'fallback',
          },
        ],
        error: null,
        source: 'config',
      });
    });

    it('returns an explicit error when the config is unreadable', async () => {
      setDefaults();
      readFileImpl = async () => {
        throw new Error('ENOENT: no such file or directory');
      };

      const app = buildApp();
      const res = await app.request('/api/gateway/models');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [],
        error: 'Could not read OpenClaw config.',
        source: 'config',
      });
    });

    it('uses a long enough timeout for model catalog fetches', async () => {
      vi.resetModules();
      vi.doMock('node:child_process', () => ({
        execFile: (...args: unknown[]) => execFileImpl(...args),
      }));
      vi.doMock('node:fs/promises', () => ({
        readFile: (...args: unknown[]) => readFileImpl(...args),
      }));
      vi.doMock('../lib/config.js', () => ({
        config: {
          auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443,
          gatewayUrl: 'http://localhost:3100', gatewayToken: 'test-token',
        },
        SESSION_COOKIE_NAME: 'nerve_session_3000',
      }));
      vi.doMock('../middleware/rate-limit.js', () => ({
        rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
        rateLimitRestart: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
      }));
      vi.doMock('../lib/openclaw-bin.js', () => ({
        resolveOpenclawBin: () => '/usr/bin/openclaw',
      }));
      vi.doMock('../lib/gateway-client.js', () => ({
        invokeGatewayTool: vi.fn(async (tool: string, args: Record<string, unknown>) => invokeGatewayImpl(tool, args)),
      }));

      const mod = await import('./gateway.js');
      expect(mod.MODEL_LIST_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    });
  });

  describe('GET /api/gateway/session-info', () => {
    it('returns model and thinking from sessions_list', async () => {
      setDefaults();
      invokeGatewayImpl = (tool: string) => {
        if (tool === 'sessions_list') {
          return {
            sessions: [{
              sessionKey: 'agent:main:main',
              model: 'anthropic/claude-opus-4',
              thinking: 'high',
            }],
          };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-info');
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.model).toBe('anthropic/claude-opus-4');
      expect(json.thinking).toBe('high');
    });

    it('passes on the provider of a model the gateway lists as a bare id', async () => {
      setDefaults();
      invokeGatewayImpl = (tool: string) => {
        if (tool === 'sessions_list') {
          return {
            sessions: [{
              sessionKey: 'agent:main:main',
              model: 'claude-haiku-5-5',
              modelProvider: 'opencode-go',
            }],
          };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-info');
      const json = (await res.json()) as Record<string, unknown>;
      expect(json).toEqual({ model: 'claude-haiku-5-5', modelProvider: 'opencode-go' });
    });

    it('returns empty object when gateway is unreachable', async () => {
      setDefaults();
      invokeGatewayImpl = () => { throw new Error('ECONNREFUSED'); };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-info');
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json).toBeDefined();
    });

    it('accepts custom sessionKey query param', async () => {
      setDefaults();
      const invokedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      invokeGatewayImpl = (tool: string, args: Record<string, unknown>) => {
        invokedCalls.push({ tool, args });
        if (tool === 'sessions_list') {
          return {
            sessions: [{
              sessionKey: 'agent:cron:test',
              model: 'openai/gpt-4o',
              thinking: 'low',
            }],
          };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-info?sessionKey=agent:cron:test');
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.model).toBe('openai/gpt-4o');
      // Verify the gateway was invoked with the correct tool
      expect(invokedCalls.some(c => c.tool === 'sessions_list')).toBe(true);
    });

    it('falls back to the first top-level root when main is absent', async () => {
      setDefaults();
      invokeGatewayImpl = (tool: string) => {
        if (tool === 'sessions_list') {
          return {
            sessions: [{
              sessionKey: 'agent:reviewer:main',
              model: 'anthropic/claude-sonnet-4',
              thinking: 'medium',
            }],
          };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-info');
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.model).toBe('anthropic/claude-sonnet-4');
      expect(json.thinking).toBe('medium');
    });
  });

  describe('POST /api/gateway/session-patch', () => {
    it('returns 400 for invalid JSON', async () => {
      setDefaults();
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'not json',
      });
      expect(res.status).toBe(400);
    });

    it('changes model via session_status tool', async () => {
      setDefaults();
      invokeGatewayImpl = () => ({});
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'anthropic/claude-opus-4', sessionKey: 'agent:main:main' }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.ok).toBe(true);
      expect(json.model).toBe('anthropic/claude-opus-4');
    });

    it('uses the first top-level root when sessionKey is omitted and main is absent', async () => {
      setDefaults();
      const invokedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      invokeGatewayImpl = (tool: string, args: Record<string, unknown>) => {
        invokedCalls.push({ tool, args });
        if (tool === 'sessions_list') {
          return {
            sessions: [
              { sessionKey: 'agent:reviewer:main' },
              { sessionKey: 'agent:reviewer:subagent:123' },
            ],
          };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-4o' }),
      });
      expect(res.status).toBe(200);
      expect(invokedCalls).toContainEqual({
        tool: 'session_status',
        args: { model: 'openai/gpt-4o', sessionKey: 'agent:reviewer:main' },
      });
    });

    it('treats whitespace-only sessionKey as missing and falls back to discovery', async () => {
      setDefaults();
      const invokedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      invokeGatewayImpl = (tool: string, args: Record<string, unknown>) => {
        invokedCalls.push({ tool, args });
        if (tool === 'sessions_list') {
          return {
            sessions: [
              { sessionKey: 'agent:reviewer:main' },
            ],
          };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-4o', sessionKey: '   ' }),
      });
      expect(res.status).toBe(200);
      expect(invokedCalls).toContainEqual({
        tool: 'session_status',
        args: { model: 'openai/gpt-4o', sessionKey: 'agent:reviewer:main' },
      });
    });

    it('returns 409 when no root session can be resolved', async () => {
      setDefaults();
      invokeGatewayImpl = (tool: string) => {
        if (tool === 'sessions_list') {
          return { sessions: [] };
        }
        return {};
      };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-4o' }),
      });
      expect(res.status).toBe(409);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.ok).toBe(false);
      expect(json.error).toBe('No active root session available. Provide sessionKey explicitly.');
    });

    it('returns 501 for thinking-only changes', async () => {
      setDefaults();
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ thinkingLevel: 'high', sessionKey: 'agent:main:main' }),
      });
      expect(res.status).toBe(501);
    });

    it('returns 502 when gateway tool fails', async () => {
      setDefaults();
      invokeGatewayImpl = () => { throw new Error('gateway down'); };
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-4o', sessionKey: 'agent:main:main' }),
      });
      expect(res.status).toBe(502);
    });

    it('validates body schema', async () => {
      setDefaults();
      const app = buildApp();
      const res = await app.request('/api/gateway/session-patch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'x'.repeat(300) }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/gateway/restart', () => {
    afterEach(() => {
      socketMock.connectOk = false;
      socketMock.lastConnect = null;
      configMock.gatewayUrl = 'http://localhost:3100';
      setGatewayMethodProbe(null);
      vi.useRealTimers();
    });

    it('resolves scheme default ports and unbracketed IPv6 hosts for port probing', () => {
      expect(resolveGatewayProbeTarget('https://gateway.example.com')).toEqual({ host: 'gateway.example.com', port: 443 });
      expect(resolveGatewayProbeTarget('http://gateway.example.com')).toEqual({ host: 'gateway.example.com', port: 80 });
      expect(resolveGatewayProbeTarget('wss://gateway.example.com')).toEqual({ host: 'gateway.example.com', port: 443 });
      expect(resolveGatewayProbeTarget('ws://gateway.example.com')).toEqual({ host: 'gateway.example.com', port: 80 });
      expect(resolveGatewayProbeTarget('http://[::1]:18789')).toEqual({ host: '::1', port: 18789 });
      expect(resolveGatewayProbeTarget('https://[::1]')).toEqual({ host: '::1', port: 443 });
    });

    it('awaits cold partial-gateway capability check before executing openclaw restart', async () => {
      const execSpy = vi.fn();
      execFileImpl = execSpy;
      setGatewayMethodProbe({
        known: () => false,
        afterConnect: async (method) => method === 'gateway.restart.request',
      });

      const app = buildApp();
      const res = await app.request('/api/gateway/restart', { method: 'POST' });

      expect(res.status).toBe(501);
      const json = await res.json() as { code: string; missing: string };
      expect(json.code).toBe('gateway_unsupported');
      expect(json.missing).toBe('gateway.restart.request');
      expect(execSpy).not.toHaveBeenCalled();
    });

    it('probes unbracketed IPv6 host and default HTTPS port 443 during restart verification', async () => {
      vi.useFakeTimers();
      socketMock.connectOk = true;
      configMock.gatewayUrl = 'https://[::1]';
      let call = 0;
      execFileImpl = (_bin: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        if (call === 0) {
          call++;
          (cb as (err: null, stdout: string) => void)(null, 'Restarted');
        } else {
          (cb as (err: null, stdout: string) => void)(null, 'Runtime: running');
        }
      };

      const app = buildApp();
      const resPromise = app.request('/api/gateway/restart', { method: 'POST' });
      await vi.runAllTimersAsync();
      const res = await resPromise;

      expect(res.status).toBe(200);
      expect(socketMock.lastConnect).toEqual({ host: '::1', port: 443 });
    });

    it('returns 500 when restart command fails', async () => {
      vi.useFakeTimers();
      execFileImpl = (_bin: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        (cb as (err: Error, stdout: string) => void)(new Error('restart failed'), '');
      };
      const app = buildApp();
      const resPromise = app.request('/api/gateway/restart', { method: 'POST' });
      await vi.runAllTimersAsync();
      const res = await resPromise;
      expect(res.status).toBe(500);
      const json = await res.json() as { ok: boolean; output: string };
      expect(json.ok).toBe(false);
    });

    it('returns 500 when status indicates stopped', async () => {
      vi.useFakeTimers();
      let call = 0;
      execFileImpl = (_bin: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        if (call === 0) {
          call++;
          (cb as (err: null, stdout: string) => void)(null, 'Restarted');
        } else {
          (cb as (err: null, stdout: string) => void)(null, 'Runtime: stopped\nlast exit 1');
        }
      };
      const app = buildApp();
      const resPromise = app.request('/api/gateway/restart', { method: 'POST' });
      await vi.runAllTimersAsync();
      const res = await resPromise;
      expect(res.status).toBe(500);
      const json = await res.json() as { ok: boolean; output: string };
      expect(json.ok).toBe(false);
      expect(json.output).toMatch(/Status:/);
      expect(json.output).toMatch(/Runtime: stopped/);
    });

    it('provides DBus session env fallbacks when vars are missing', async () => {
      vi.useFakeTimers();
      const origXdg = process.env.XDG_RUNTIME_DIR;
      const origDbus = process.env.DBUS_SESSION_BUS_ADDRESS;
      delete process.env.XDG_RUNTIME_DIR;
      delete process.env.DBUS_SESSION_BUS_ADDRESS;

      let capturedEnv: Record<string, string> | undefined;
      execFileImpl = (_bin: unknown, _args: unknown, opts: unknown, cb: unknown) => {
        capturedEnv = (opts as { env: Record<string, string> }).env;
        (cb as (err: Error, stdout: string) => void)(new Error('restart failed'), '');
      };
      const app = buildApp();
      const resPromise = app.request('/api/gateway/restart', { method: 'POST' });
      await vi.runAllTimersAsync();
      await resPromise;

      expect(capturedEnv).toBeDefined();
      expect(capturedEnv!.XDG_RUNTIME_DIR).toMatch(/^\/run\/user\/\d+$/);
      expect(capturedEnv!.DBUS_SESSION_BUS_ADDRESS).toMatch(/^unix:path=\/run\/user\/\d+\/bus$/);

      // Restore
      if (origXdg !== undefined) process.env.XDG_RUNTIME_DIR = origXdg;
      if (origDbus !== undefined) process.env.DBUS_SESSION_BUS_ADDRESS = origDbus;
    });

    it('returns 200 on successful restart with port reachable', async () => {
      vi.useFakeTimers();
      socketMock.connectOk = true;
      let call = 0;
      execFileImpl = (_bin: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        if (call === 0) {
          call++;
          (cb as (err: null, stdout: string) => void)(null, 'Restarted');
        } else {
          (cb as (err: null, stdout: string) => void)(null, 'Runtime: running');
        }
      };
      const app = buildApp();
      const resPromise = app.request('/api/gateway/restart', { method: 'POST' });
      await vi.runAllTimersAsync();
      const res = await resPromise;
      expect(res.status).toBe(200);
      const json = await res.json() as { ok: boolean; output: string };
      expect(json.ok).toBe(true);
      expect(json.output).toMatch(/successfully/i);
    });

    it('returns 500 when status says running but port is not reachable', async () => {
      vi.useFakeTimers();
      socketMock.connectOk = false;
      let call = 0;
      execFileImpl = (_bin: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        if (call === 0) {
          call++;
          (cb as (err: null, stdout: string) => void)(null, 'Restarted');
        } else {
          (cb as (err: null, stdout: string) => void)(null, 'Runtime: running');
        }
      };
      const app = buildApp();
      const resPromise = app.request('/api/gateway/restart', { method: 'POST' });
      await vi.runAllTimersAsync();
      const res = await resPromise;
      expect(res.status).toBe(500);
      const json = await res.json() as { ok: boolean; output: string };
      expect(json.ok).toBe(false);
      expect(json.output).toMatch(/port not ready/);
    });
  });
});
