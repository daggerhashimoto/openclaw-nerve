/** Tests for the memories API routes. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

describe('memories routes', () => {
  let homeDir: string;
  let tmpDir: string;
  let researchWorkspace: string;
  let memoryPath: string;
  let memoryDir: string;
  let broadcastMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memories-test-'));
    tmpDir = path.join(homeDir, '.openclaw', 'workspace');
    researchWorkspace = path.join(homeDir, '.openclaw', 'workspace-research');
    memoryDir = path.join(tmpDir, 'memory');
    memoryPath = path.join(tmpDir, 'MEMORY.md');
    await fs.mkdir(memoryDir, { recursive: true });
    await fs.mkdir(researchWorkspace, { recursive: true });
    broadcastMock = vi.fn();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function buildApp() {
    vi.resetModules();
    vi.doMock('../lib/config.js', () => ({
      config: {
        auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443,
        home: homeDir,
        memoryPath,
        memoryDir,
      },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));
    vi.doMock('../lib/gateway-client.js', () => ({
      invokeGatewayTool: vi.fn(async () => ({})),
    }));
    vi.doMock('./events.js', () => ({
      broadcast: broadcastMock,
    }));

    const mod = await import('./memories.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  async function loadFileWatcher() {
    vi.resetModules();

    vi.doMock('../lib/config.js', () => ({
      config: {
        auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443,
        home: homeDir,
        memoryPath,
        memoryDir,
        workspaceWatchRecursive: false,
      },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    vi.doMock('../routes/events.js', () => ({
      broadcast: broadcastMock,
    }));

    return import('../lib/file-watcher.js');
  }

  async function waitForBroadcast(
    matcher: (call: Array<unknown>) => boolean,
    timeoutMs = 2000,
  ) {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (broadcastMock.mock.calls.some((call) => matcher(call as Array<unknown>))) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error(`Timed out waiting for broadcast. Calls: ${JSON.stringify(broadcastMock.mock.calls)}`);
  }

  async function allowWatcherToSettle() {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  describe('GET /api/memories', () => {
    it('returns empty array when no memories exist', async () => {
      const app = await buildApp();
      const res = await app.request('/api/memories');
      expect(res.status).toBe(200);
      const json = (await res.json()) as Array<unknown>;
      expect(Array.isArray(json)).toBe(true);
      expect(json).toHaveLength(0);
    });

    it('parses sections and items from MEMORY.md', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Preferences
- Dark mode enabled
- Timezone is UTC+3

## Decisions
- Use Hono over Express
`);

      const app = await buildApp();
      const res = await app.request('/api/memories');
      expect(res.status).toBe(200);
      const json = (await res.json()) as Array<{ type: string; text: string }>;

      const sections = json.filter(m => m.type === 'section');
      expect(sections).toHaveLength(2);
      expect(sections[0].text).toBe('Preferences');

      const items = json.filter(m => m.type === 'item');
      expect(items).toHaveLength(3);
      expect(items[0].text).toBe('Dark mode enabled');
    });

    it('includes daily file entries', async () => {
      await fs.writeFile(path.join(memoryDir, '2026-02-26.md'), `## Morning standup
- Discussed roadmap
`);

      const app = await buildApp();
      const res = await app.request('/api/memories');
      const json = (await res.json()) as Array<{ type: string; text: string; date?: string }>;

      const daily = json.filter(m => m.type === 'daily');
      expect(daily.length).toBeGreaterThanOrEqual(1);
      expect(daily[0].date).toBe('2026-02-26');
      expect(daily[0].text).toBe('Morning standup');
    });
  });

  describe('agent-scoped memories', () => {
    it('reads MEMORY.md from the requested agent workspace', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      await fs.writeFile(memoryPath, '# MEMORY.md\n\n## Main Facts\n- Main only\n');
      await fs.writeFile(
        path.join(researchWorkspace, 'MEMORY.md'),
        '# MEMORY.md\n\n## Research Facts\n- Research only\n',
      );

      const app = await buildApp();
      const res = await app.request('/api/memories?agentId=research');

      expect(res.status).toBe(200);
      const json = (await res.json()) as Array<{ type: string; text: string }>;
      const texts = json.map((item) => item.text);
      expect(texts).toContain('Research Facts');
      expect(texts).toContain('Research only');
      expect(texts).not.toContain('Main Facts');
      expect(texts).not.toContain('Main only');
    });

    it('writes memories into the requested agent workspace and broadcasts agentId', async () => {
      await fs.mkdir(researchWorkspace, { recursive: true });
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      await fs.writeFile(path.join(researchWorkspace, 'MEMORY.md'), '# MEMORY.md\n');

      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'research', text: 'Research fact', section: 'Facts' }),
      });

      expect(res.status).toBe(200);
      await expect(fs.readFile(path.join(researchWorkspace, 'MEMORY.md'), 'utf-8')).resolves.toContain('Research fact');
      await expect(fs.readFile(memoryPath, 'utf-8')).resolves.not.toContain('Research fact');
      expect(broadcastMock).toHaveBeenCalledWith(
        'memory.changed',
        expect.objectContaining({ agentId: 'research', action: 'create', section: 'Facts' }),
      );
    });
  });

  describe('POST /api/memories', () => {
    const append = (app: Hono) => app.request('/api/memories', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'New note', section: 'Facts' }),
    });

    it('creates only after ENOENT, preserving other sections when inserting a note', async () => {
      const app = await buildApp();
      expect((await append(app)).status).toBe(200);
      const existing = '# MEMORY.md\n\n## Facts\n- Old note\n\n\n## Plans\n- Keep spacing\n';
      await fs.writeFile(memoryPath, existing);
      expect((await append(app)).status).toBe(200);
      expect(await fs.readFile(memoryPath, 'utf8')).toBe(existing.replace('- Old note', '- Old note\n- New note'));
    });

    it('leaves the old file and sends no notice if atomic replacement fails', async () => {
      const app = await buildApp();
      await fs.writeFile(memoryPath, 'Original');
      vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk error'));
      expect((await append(app)).status).toBe(500);
      expect(await fs.readFile(memoryPath, 'utf8')).toBe('Original');
      expect((await fs.readdir(tmpDir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
      expect(broadcastMock).not.toHaveBeenCalled();
    });

    it('returns 400 when text is empty', async () => {
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '' }),
      });
      expect(res.status).toBe(400);
    });

    it('creates a new memory in MEMORY.md', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Remember this fact', section: 'Facts' }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; result: { written: boolean; section: string } };
      expect(json.ok).toBe(true);
      expect(json.result.section).toBe('Facts');

      // Verify file was updated
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).toContain('## Facts');
      expect(content).toContain('- Remember this fact');
    });

    it('uses "General" as default section', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      const app = await buildApp();
      await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'No section specified' }),
      });
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).toContain('## General');
    });

    it('appends to existing section', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Facts
- Existing fact
`);
      const app = await buildApp();
      await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Another fact', section: 'Facts' }),
      });
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).toContain('- Existing fact');
      expect(content).toContain('- Another fact');
    });

    it('folds a memory typed on several lines into one bullet the list shows and delete removes', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Facts
- Existing fact
`);
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Deploys go out on Friday\r\n  after the freeze  \n\n- never before noon',
          section: 'Facts',
        }),
      });
      expect(res.status).toBe(200);

      const folded = 'Deploys go out on Friday after the freeze - never before noon';
      await expect(fs.readFile(memoryPath, 'utf-8')).resolves.toBe(`# MEMORY.md

## Facts
- Existing fact
- ${folded}
`);

      const listRes = await app.request('/api/memories');
      const list = (await listRes.json()) as Array<{ type: string; text: string }>;
      expect(list.filter((m) => m.type === 'item').map((m) => m.text)).toEqual(['Existing fact', folded]);

      const delRes = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: folded, type: 'item' }),
      });
      expect(delRes.status).toBe(200);
      await expect(fs.readFile(memoryPath, 'utf-8')).resolves.toBe(`# MEMORY.md

## Facts
- Existing fact
`);
    });
  });

  describe('DELETE /api/memories', () => {
    it('returns 400 when query is empty', async () => {
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '' }),
      });
      expect(res.status).toBe(400);
    });

    it('deletes an item from MEMORY.md', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Preferences
- Dark mode
- Light mode
`);
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Dark mode', type: 'item' }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; result: { deleted: number } };
      expect(json.ok).toBe(true);
      expect(json.result.deleted).toBe(1);

      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).not.toContain('Dark mode');
      expect(content).toContain('Light mode');
    });

    it('deletes a section from MEMORY.md', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Section A
- Item 1

## Section B
- Item 2
`);
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Section A', type: 'section' }),
      });
      expect(res.status).toBe(200);
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).not.toContain('Section A');
      expect(content).toContain('Section B');
    });

    it('returns 404 when memory not found', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'nonexistent item' }),
      });
      expect(res.status).toBe(404);
    });

    it('removes one identical bullet, not every copy across sections', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n\n## Work\n- Same text\n\n## Home\n- Same text\n');
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Same text', type: 'item' }),
      });
      expect(res.status).toBe(200);
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content.match(/- Same text/g)).toHaveLength(1);
    });

    it('removes the bullet only from the named section', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n\n## Work\n- Same text\n\n## Home\n- Same text\n');
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Same text', type: 'item', section: 'Home' }),
      });
      expect(res.status).toBe(200);
      expect(await fs.readFile(memoryPath, 'utf-8')).toBe('# MEMORY.md\n\n## Work\n- Same text\n\n## Home\n');
    });

    it('keeps CRLF line endings when deleting a bullet', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\r\n\r\n## Work\r\n- One\r\n- Two\r\n');
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'One', type: 'item' }),
      });
      expect(res.status).toBe(200);
      expect(await fs.readFile(memoryPath, 'utf-8')).toBe('# MEMORY.md\r\n\r\n## Work\r\n- Two\r\n');
    });
  });

  describe('CRLF sections and filesystems without hard links', () => {
    it('reads a CRLF section without carriage returns and writes it back with CRLF', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\r\n\r\n## Notes\r\n- One\r\n- Two\r\n\r\n## Other\r\n- Keep\r\n');
      const app = await buildApp();
      const loaded = (await (await app.request('/api/memories/section?title=Notes')).json()) as { content: string };
      expect(loaded.content).toBe('- One\n- Two');

      const res = await app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Notes', content: '- One\n- Three', baseContent: loaded.content }),
      });
      expect(res.status).toBe(200);
      const saved = await fs.readFile(memoryPath, 'utf-8');
      expect(saved).toContain('## Notes\r\n- One\r\n- Three\r\n');
      expect(saved).toContain('## Other\r\n- Keep');
      expect(saved.replace(/\r\n/g, '')).not.toContain('\n');
    });

    it.each(['EPERM', 'EXDEV', 'ENOTSUP'])('creates MEMORY.md when hard links fail with %s', async (code) => {
      vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'First note', section: 'Facts' }),
      });
      expect(res.status).toBe(200);
      await expect(fs.readFile(memoryPath, 'utf-8')).resolves.toContain('- First note');
      expect((await fs.readdir(tmpDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('adds to a MEMORY.md created between the missing read and the create', async () => {
      const realLink = fs.link.bind(fs);
      vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
        await fs.writeFile(String(to), '# MEMORY.md\n\n## Facts\n- Agent wrote this\n');
        return realLink(from, to);
      });
      const app = await buildApp();
      const res = await app.request('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Mine', section: 'Facts' }),
      });
      expect(res.status).toBe(200);
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).toContain('- Agent wrote this');
      expect(content).toContain('- Mine');
    });
  });

  describe('GET /api/memories/section', () => {
    it('returns section content', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## My Section
- Item 1
- Item 2
`);
      const app = await buildApp();
      const res = await app.request('/api/memories/section?title=My%20Section');
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; content: string };
      expect(json.ok).toBe(true);
      expect(json.content).toContain('Item 1');
    });

    it('returns 400 when title is missing', async () => {
      const app = await buildApp();
      const res = await app.request('/api/memories/section');
      expect(res.status).toBe(400);
    });

    it('returns 404 when section not found', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      const app = await buildApp();
      const res = await app.request('/api/memories/section?title=Nonexistent');
      expect(res.status).toBe(404);
    });

    it('validates date format to prevent traversal', async () => {
      const app = await buildApp();
      const res = await app.request('/api/memories/section?title=Test&date=../../etc');
      expect(res.status).toBe(400);
    });
  });

  describe('PUT /api/memories/section', () => {
    it('updates section content', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Editable
- Old content
`);
      const app = await buildApp();
      const res = await app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Editable', content: '- New content' }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; result: { updated: boolean } };
      expect(json.ok).toBe(true);

      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).toContain('New content');
      expect(content).not.toContain('Old content');
    });

    it('returns 404 when section not found', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      const app = await buildApp();
      const res = await app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Missing', content: 'stuff' }),
      });
      expect(res.status).toBe(404);
    });

    async function putSection(app: Awaited<ReturnType<typeof buildApp>>, body: Record<string, unknown>) {
      return app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('saves when baseContent is the section as the editor loaded it', async () => {
      await fs.writeFile(memoryPath, `# MEMORY.md

## Editable
- Old content

## Other
- Keep me
`);
      const app = await buildApp();
      const loaded = (await (await app.request('/api/memories/section?title=Editable')).json()) as { content: string };

      const res = await putSection(app, { title: 'Editable', content: '- New content', baseContent: loaded.content });

      expect(res.status).toBe(200);
      const content = await fs.readFile(memoryPath, 'utf-8');
      expect(content).toContain('- New content');
      expect(content).not.toContain('Old content');
      expect(content).toContain('- Keep me');
    });

    it('answers 409 and keeps the file when the section changed since the editor opened', async () => {
      const onDisk = `# MEMORY.md

## Editable
- Old content
- Added by the agent
`;
      await fs.writeFile(memoryPath, onDisk);
      const app = await buildApp();

      const res = await putSection(app, {
        title: 'Editable',
        content: '- Old content, fixed',
        baseContent: '- Old content',
      });

      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual({ ok: false, error: 'Section changed since you opened it' });
      await expect(fs.readFile(memoryPath, 'utf-8')).resolves.toBe(onDisk);
      expect(broadcastMock).not.toHaveBeenCalled();
    });

    it('answers 409 when an empty section gained bullets since the editor opened', async () => {
      const onDisk = `# MEMORY.md

## Editable
- First bullet from the agent
`;
      await fs.writeFile(memoryPath, onDisk);
      const app = await buildApp();

      const res = await putSection(app, { title: 'Editable', content: '- Typed by the operator', baseContent: '' });

      expect(res.status).toBe(409);
      await expect(fs.readFile(memoryPath, 'utf-8')).resolves.toBe(onDisk);
    });

    it('checks a daily section against its own file', async () => {
      const dailyPath = path.join(memoryDir, '2026-02-26.md');
      const onDisk = '## Morning\n- Standup\n- Added by the agent\n';
      await fs.writeFile(dailyPath, onDisk);
      const app = await buildApp();

      const stale = await putSection(app, {
        title: 'Morning',
        content: '- Standup moved',
        baseContent: '- Standup',
        date: '2026-02-26',
      });
      expect(stale.status).toBe(409);
      await expect(fs.readFile(dailyPath, 'utf-8')).resolves.toBe(onDisk);

      const current = await putSection(app, {
        title: 'Morning',
        content: '- Standup moved\n- Added by the agent',
        baseContent: '- Standup\n- Added by the agent',
        date: '2026-02-26',
      });
      expect(current.status).toBe(200);
      await expect(fs.readFile(dailyPath, 'utf-8')).resolves.toContain('- Standup moved');
    });
  });

  describe('a daily file with no ## heading', () => {
    type Row = { type: string; text: string; date?: string };

    async function dailyRows(app: Awaited<ReturnType<typeof buildApp>>): Promise<Row[]> {
      const res = await app.request('/api/memories');
      return ((await res.json()) as Row[]).filter((m) => m.type === 'daily');
    }

    it('lists one row for the day, titled by its # heading or else its file name', async () => {
      await fs.writeFile(path.join(memoryDir, '2026-05-10.md'), '# Friday notes\n- Agreed the launch date\n- Moved the call\n');
      await fs.writeFile(path.join(memoryDir, '2026-05-22-wake-word-pr.md'), '- Opened the wake word PR\n');
      await fs.writeFile(path.join(memoryDir, '2026-05-12.md'), '# 2026-05-12\n\n## Morning\n- Standup\n');
      const app = await buildApp();

      await expect(dailyRows(app)).resolves.toEqual([
        { type: 'daily', date: '2026-05-22-wake-word-pr', text: '2026-05-22-wake-word-pr' },
        { type: 'daily', date: '2026-05-12', text: 'Morning' },
        { type: 'daily', date: '2026-05-10', text: 'Friday notes' },
      ]);
    });

    it('picks the seven days from files that have rows, not the seven newest names', async () => {
      await fs.writeFile(path.join(memoryDir, '2026-05-31.md'), '');
      await fs.writeFile(path.join(memoryDir, '2026-05-30.md'), '# 2026-05-30\n');
      for (let day = 1; day <= 8; day++) {
        const name = `2026-05-0${day}`;
        await fs.writeFile(path.join(memoryDir, `${name}.md`), `# ${name}\n- Note ${day}\n`);
      }
      const app = await buildApp();

      const rows = await dailyRows(app);

      expect(rows.map((r) => r.date)).toEqual([
        '2026-05-08', '2026-05-07', '2026-05-06', '2026-05-05', '2026-05-04', '2026-05-03', '2026-05-02',
      ]);
    });

    it('opens the day, saves its body under the same heading, and refuses a stale save', async () => {
      const dailyPath = path.join(memoryDir, '2026-05-10.md');
      await fs.writeFile(dailyPath, '# 2026-05-10\n- Agreed the launch date\n- Moved the call\n');
      const app = await buildApp();
      const query = 'title=2026-05-10&date=2026-05-10';

      const loaded = (await (await app.request(`/api/memories/section?${query}`)).json()) as { ok: boolean; content: string };
      expect(loaded).toEqual({ ok: true, content: '- Agreed the launch date\n- Moved the call' });

      const put = (body: Record<string, unknown>) => app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '2026-05-10', date: '2026-05-10', ...body }),
      });

      const stale = await put({ content: '- Rewritten', baseContent: '- Agreed the launch date' });
      expect(stale.status).toBe(409);
      await expect(fs.readFile(dailyPath, 'utf-8')).resolves.toBe('# 2026-05-10\n- Agreed the launch date\n- Moved the call\n');

      const saved = await put({ content: '- Agreed the launch date\n- Moved the call to Monday', baseContent: loaded.content });
      expect(saved.status).toBe(200);
      await expect(fs.readFile(dailyPath, 'utf-8')).resolves.toBe('# 2026-05-10\n- Agreed the launch date\n- Moved the call to Monday\n');
    });

    it('opens and saves a day that has no heading at all', async () => {
      const dailyPath = path.join(memoryDir, '2026-05-22-wake-word-pr.md');
      await fs.writeFile(dailyPath, '- Opened the wake word PR\n');
      const app = await buildApp();

      const loaded = await app.request('/api/memories/section?title=2026-05-22-wake-word-pr&date=2026-05-22-wake-word-pr');
      await expect(loaded.json()).resolves.toEqual({ ok: true, content: '- Opened the wake word PR' });

      const saved = await app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '2026-05-22-wake-word-pr', date: '2026-05-22-wake-word-pr', content: '- Merged it' }),
      });
      expect(saved.status).toBe(200);
      await expect(fs.readFile(dailyPath, 'utf-8')).resolves.toBe('- Merged it\n');
    });

    it('deletes the day and leaves the other days alone', async () => {
      const dailyPath = path.join(memoryDir, '2026-05-10.md');
      await fs.writeFile(dailyPath, '# 2026-05-10\n- Agreed the launch date\n');
      await fs.writeFile(path.join(memoryDir, '2026-05-09.md'), '# 2026-05-09\n- Older day\n');
      const app = await buildApp();

      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '2026-05-10', type: 'daily', date: '2026-05-10' }),
      });

      expect(res.status).toBe(200);
      await expect(fs.access(dailyPath)).rejects.toThrow();
      expect((await dailyRows(app)).map((r) => r.date)).toEqual(['2026-05-09']);
    });

    it('stops listing a day once its last ## section is deleted', async () => {
      await fs.writeFile(path.join(memoryDir, '2026-05-12.md'), '# 2026-05-12\n\n## Morning\n- Standup\n');
      const app = await buildApp();

      const res = await app.request('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Morning', type: 'daily', date: '2026-05-12' }),
      });

      expect(res.status).toBe(200);
      await expect(dailyRows(app)).resolves.toEqual([]);
    });

    it('returns HTTP 500 instead of empty 200 or 404 when MEMORY.md fails to read with EACCES', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n\n## Facts\n- Secret fact\n');
      const app = await buildApp();
      const origReadFile = fs.readFile.bind(fs);
      const scopedSpy = vi.spyOn(fs, 'readFile').mockImplementation(((filePath: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
        if (String(filePath) === memoryPath) {
          const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          return Promise.reject(err);
        }
        return (origReadFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...rest);
      }) as typeof fs.readFile);

      try {
        const getRes = await app.request('/api/memories');
        expect(getRes.status).toBe(500);

        const writes = vi.spyOn(fs, 'writeFile');
        const postRes = await app.request('/api/memories', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'Should never replace the file' }),
        });
        expect(postRes.status).toBe(500);
        expect(writes).not.toHaveBeenCalled();
        expect(broadcastMock).not.toHaveBeenCalled();

        const delRes = await app.request('/api/memories', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'Secret fact', type: 'item' }),
        });
        expect(delRes.status).toBe(500);
      } finally {
        scopedSpy.mockRestore();
      }
    });

    it('falls back to gateway MEMORY.md when local file is empty and workspace is remote', async () => {
      await fs.writeFile(memoryPath, '');
      vi.resetModules();
      vi.doMock('../lib/config.js', () => ({
        config: {
          auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443,
          home: homeDir,
          memoryPath,
          memoryDir,
        },
        SESSION_COOKIE_NAME: 'nerve_session_3000',
      }));
      vi.doMock('../middleware/rate-limit.js', () => ({
        rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
      }));
      vi.doMock('../lib/gateway-client.js', () => ({
        invokeGatewayTool: vi.fn(async () => ({})),
      }));
      vi.doMock('./events.js', () => ({
        broadcast: broadcastMock,
      }));
      vi.doMock('../lib/workspace-detect.js', () => ({
        isWorkspaceLocal: vi.fn(async () => false),
      }));
      vi.doMock('../lib/gateway-rpc.js', () => ({
        gatewayFilesGet: vi.fn(async () => ({ content: '## Remote\n- From gateway\n' })),
        gatewayFilesSet: vi.fn(async () => {}),
      }));

      try {
        const mod = await import('./memories.js');
        const app = new Hono();
        app.route('/', mod.default);

        const res = await app.request('/api/memories');
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data).toEqual([
          { type: 'section', text: 'Remote' },
          { type: 'item', text: 'From gateway' },
        ]);
      } finally {
        vi.doUnmock('../lib/workspace-detect.js');
        vi.doUnmock('../lib/gateway-rpc.js');
      }
    });

    it('falls back to gateway MEMORY.md in remote mode even when local read fails with EACCES', async () => {
      await fs.writeFile(memoryPath, '## Local\n- Unreadable\n');
      vi.resetModules();
      vi.doMock('../lib/config.js', () => ({
        config: {
          auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443,
          home: homeDir,
          memoryPath,
          memoryDir,
        },
        SESSION_COOKIE_NAME: 'nerve_session_3000',
      }));
      vi.doMock('../middleware/rate-limit.js', () => ({
        rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
      }));
      vi.doMock('../lib/gateway-client.js', () => ({
        invokeGatewayTool: vi.fn(async () => ({})),
      }));
      vi.doMock('./events.js', () => ({
        broadcast: broadcastMock,
      }));
      vi.doMock('../lib/workspace-detect.js', () => ({
        isWorkspaceLocal: vi.fn(async () => false),
      }));
      vi.doMock('../lib/gateway-rpc.js', () => ({
        gatewayFilesGet: vi.fn(async () => ({ content: '## Remote\n- Readable from gateway\n' })),
        gatewayFilesSet: vi.fn(async () => {}),
      }));

      const origReadFile = fs.readFile.bind(fs);
      const scopedSpy = vi.spyOn(fs, 'readFile').mockImplementation(((filePath: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
        if (String(filePath) === memoryPath) {
          const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          return Promise.reject(err);
        }
        return (origReadFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...rest);
      }) as typeof fs.readFile);

      try {
        const mod = await import('./memories.js');
        const app = new Hono();
        app.route('/', mod.default);

        const res = await app.request('/api/memories');
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data).toEqual([
          { type: 'section', text: 'Remote' },
          { type: 'item', text: 'Readable from gateway' },
        ]);
      } finally {
        scopedSpy.mockRestore();
        vi.doUnmock('../lib/workspace-detect.js');
        vi.doUnmock('../lib/gateway-rpc.js');
      }
    });
  });

  describe('file watcher broadcasts', () => {
    it('includes agentId when MEMORY.md changes on disk', async () => {
      await fs.writeFile(memoryPath, '# MEMORY.md\n');
      const { startFileWatcher, stopFileWatcher } = await loadFileWatcher();

      startFileWatcher();
      await allowWatcherToSettle();
      await fs.writeFile(memoryPath, '# MEMORY.md\n\n## Facts\n- Updated\n');

      await waitForBroadcast(([event, payload]) => (
        event === 'memory.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { file?: string; agentId?: string }).file === 'MEMORY.md'
        && (payload as { file?: string; agentId?: string }).agentId === 'main'
      ));

      await waitForBroadcast(([event, payload]) => (
        event === 'file.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { path?: string; agentId?: string }).path === 'MEMORY.md'
        && (payload as { path?: string; agentId?: string }).agentId === 'main'
      ));

      stopFileWatcher();
    });

    it('includes agentId when daily memory files change on disk', async () => {
      const dailyPath = path.join(memoryDir, '2026-02-26.md');
      await fs.writeFile(dailyPath, '## Morning\n- First\n');
      const { startFileWatcher, stopFileWatcher } = await loadFileWatcher();

      startFileWatcher();
      await allowWatcherToSettle();
      await fs.writeFile(dailyPath, '## Morning\n- Updated\n');

      await waitForBroadcast(([event, payload]) => (
        event === 'memory.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { file?: string; agentId?: string }).file === '2026-02-26.md'
        && (payload as { file?: string; agentId?: string }).agentId === 'main'
      ));

      await waitForBroadcast(([event, payload]) => (
        event === 'file.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { path?: string; agentId?: string }).path === 'memory/2026-02-26.md'
        && (payload as { path?: string; agentId?: string }).agentId === 'main'
      ));

      stopFileWatcher();
    });

    it('includes scoped agentId when a non-main MEMORY.md changes on disk', async () => {
      const researchMemoryPath = path.join(researchWorkspace, 'MEMORY.md');
      await fs.writeFile(researchMemoryPath, '# MEMORY.md\n');
      const { startFileWatcher, stopFileWatcher } = await loadFileWatcher();

      startFileWatcher();
      await allowWatcherToSettle();
      await fs.writeFile(researchMemoryPath, '# MEMORY.md\n\n## Facts\n- Research update\n');

      await waitForBroadcast(([event, payload]) => (
        event === 'memory.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { file?: string; agentId?: string }).file === 'MEMORY.md'
        && (payload as { file?: string; agentId?: string }).agentId === 'research'
      ));

      await waitForBroadcast(([event, payload]) => (
        event === 'file.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { path?: string; agentId?: string }).path === 'MEMORY.md'
        && (payload as { path?: string; agentId?: string }).agentId === 'research'
      ));

      stopFileWatcher();
    });

    it('includes scoped agentId when a non-main daily memory file changes on disk', async () => {
      const researchMemoryDir = path.join(researchWorkspace, 'memory');
      const researchDailyPath = path.join(researchMemoryDir, '2026-02-26.md');
      await fs.mkdir(researchMemoryDir, { recursive: true });
      await fs.writeFile(researchDailyPath, '## Morning\n- First\n');
      const { startFileWatcher, stopFileWatcher } = await loadFileWatcher();

      startFileWatcher();
      await allowWatcherToSettle();
      await fs.writeFile(researchDailyPath, '## Morning\n- Updated\n');

      await waitForBroadcast(([event, payload]) => (
        event === 'memory.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { file?: string; agentId?: string }).file === '2026-02-26.md'
        && (payload as { file?: string; agentId?: string }).agentId === 'research'
      ));

      await waitForBroadcast(([event, payload]) => (
        event === 'file.changed'
        && payload !== null
        && typeof payload === 'object'
        && (payload as { path?: string; agentId?: string }).path === 'memory/2026-02-26.md'
        && (payload as { path?: string; agentId?: string }).agentId === 'research'
      ));

      stopFileWatcher();
    });
  });
});
