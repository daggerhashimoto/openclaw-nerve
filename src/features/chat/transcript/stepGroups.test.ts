import { describe, expect, it } from 'vitest';
import type { WorkStep } from './steps';
import { groupSteps, isProbeStep, summarizeProbeGroup } from './stepGroups';

const step = (key: string, name: string, input: Record<string, unknown> = {}, more: Partial<WorkStep> = {}): WorkStep => ({
  key,
  kind: 'call',
  at: 1000,
  call: { name, input },
  rawText: '',
  preview: name,
  result: 'ok',
  failed: false,
  ...more,
});

const thought = (key: string, rawText = 'Thinking about it'): WorkStep => ({
  key,
  kind: 'thought',
  at: 1000,
  call: null,
  rawText,
  preview: '',
  failed: false,
});

const said = (key: string, rawText = 'Checking the config next.'): WorkStep => ({
  key,
  kind: 'said',
  at: 1000,
  call: null,
  rawText,
  preview: '',
  failed: false,
});

describe('isProbeStep', () => {
  it('treats completed read-only tools, read-only shell commands, read-only Python scripts, and thoughts as probes', () => {
    expect(isProbeStep(step('1', 'read', { path: 'src/a.ts' }))).toBe(true);
    expect(isProbeStep(step('2', 'Grep', { pattern: 'foo' }))).toBe(true);
    expect(isProbeStep(step('3', 'exec', { command: 'timeout 90 grep -ln "prepareSessionPatchRuntime" src' }))).toBe(true);
    expect(isProbeStep(step('4', 'exec', { command: "python3 - <<'PY'\nimport json\nprint(open('/home/u/.openclaw/auth-profiles.json').read())\nPY" }))).toBe(true);
    expect(isProbeStep(step('5', 'exec', { command: 'openclaw codex --help' }))).toBe(true);
    expect(isProbeStep(thought('6'))).toBe(true);
  });

  it('never treats running, failed, approval, state-changing, or narration steps as probes', () => {
    expect(isProbeStep(step('1', 'read', { path: 'a.ts' }, { live: { id: '1', toolName: 'read', description: '', explanation: '', startedAt: 1, phase: 'running' } }))).toBe(false);
    expect(isProbeStep(step('2', 'read', { path: 'a.ts' }, { failed: true }))).toBe(false);
    expect(isProbeStep(step('3', 'exec', { command: 'ls' }), 'waiting')).toBe(false);
    expect(isProbeStep(step('4', 'edit', { path: 'a.ts' }))).toBe(false);
    expect(isProbeStep(step('5', 'write', { path: 'a.ts' }))).toBe(false);
    expect(isProbeStep(step('6', 'exec', { command: 'npm test' }))).toBe(false);
    expect(isProbeStep(step('7', 'exec', { command: "python3 - <<'PY'\nopen('a.ts', 'w').write('x')\nPY" }))).toBe(false);
    expect(isProbeStep(said('8'))).toBe(false);
  });

  it.each([
    'git status && touch flag', 'rg foo src > report.txt', 'pwd && mkdir sample', 'ls | tee listing.txt', 'git fetch origin', 'cat a.ts 2> errors.log', 'sed -n "$SCRIPT" a.ts',
  ])('never takes a command that may change something for one: %s', (command) => {
    expect(isProbeStep(step('1', 'exec', { command }))).toBe(false);
    expect(groupSteps([step('0', 'read', { path: 'notes.md' }), step('1', 'exec', { command })]).map((item) => item.kind)).toEqual(['step', 'step']);
  });

  it('needs proof that a call came back well', () => {
    const status = { command: 'git status' };
    const live = { id: '1', toolName: 'exec', description: '', explanation: '', startedAt: 1, phase: 'completed' as const };
    expect(isProbeStep(step('1', 'exec', status, { result: '' }))).toBe(true);
    expect(isProbeStep(step('1', 'exec', status, { result: undefined, cameBack: true }))).toBe(true);
    expect(isProbeStep(step('1', 'exec', status, { result: undefined, live }))).toBe(true);
    expect(isProbeStep(step('1', 'exec', status, { result: undefined }))).toBe(false);
    for (const end of ['asked', 'refused', 'open'] as const) expect(isProbeStep(step('1', 'exec', status, { call: { name: 'exec', input: status, end } }))).toBe(false);
    expect(isProbeStep(step('1', 'exec', status, { call: { name: 'exec', input: status, exitCode: 128 } }))).toBe(false);
    expect(isProbeStep(step('1', 'exec', status, { call: { name: 'exec', input: status, stillRuns: true } }))).toBe(false);
  });

  it('looks at what a tool is told to do, and into the scripts of Codex', () => {
    expect(isProbeStep(step('1', 'session_status', {}))).toBe(true);
    expect(isProbeStep(step('1', 'session_status', { model: 'other' }))).toBe(false);
    expect(isProbeStep(step('1', 'process', { action: 'poll' }))).toBe(true);
    expect(isProbeStep(step('1', 'process', {}))).toBe(false);
    const script = (input: string) => isProbeStep(step('1', 'exec', { input }));
    expect(script('const r = await tools.exec_command({cmd: "git status", workdir: "/w", yield_time_ms: 1000}); text(r.output)')).toBe(true);
    expect(script('await tools.web__run({search_query: [{q: "a"}]})')).toBe(true);
    expect(script('await tools.write_stdin({session_id: 4, chars: ""})')).toBe(true);
    for (const input of [
      'await tools.exec_command({cmd: "git status && touch flag"})', 'await tools.exec_command({cmd: "cat " + file})', 'await tools.exec_command({cmd: "ls"}); await tools.apply_patch(patch)',
      'const { exec_command } = tools; await exec_command({cmd: "ls"})', 'await tools[name]({cmd: "ls"})', 'await tools.write_stdin({session_id: 4, chars: "y"})', 'text(1 + 1)',
    ]) expect(script(input)).toBe(false);
  });
});

describe('groupSteps', () => {
  it('folds consecutive read-only probes and interleaved thoughts into one milestone while keeping the running step standalone', () => {
    const steps: WorkStep[] = [
      step('s1', 'exec', { command: "python3 - <<'PY'\nprint(open('/home/u/.openclaw/auth-profiles.json').read())\nPY" }),
      thought('s2', 'Need to find prepareSessionPatchRuntime'),
      step('s3', 'exec', { command: 'timeout 90 grep -ln "prepareSessionPatchRuntime" dist' }),
      step('s4', 'exec', { command: "python3 - <<'PY'\nimport glob\nprint(glob.glob('/home/u/.openclaw/agents/main/agent/codex-home/*'))\nPY" }),
      step('s5', 'Bash', { command: 'cd /home/ubuntu && timeout 30 openclaw codex --help', description: 'Check Codex CLI and login state' }, {
        live: { id: 's5', toolName: 'Bash', description: 'Check Codex CLI and login state', explanation: 'Check Codex CLI and login state', startedAt: 2000, phase: 'running' },
      }),
    ];

    const items = groupSteps(steps);
    expect(items).toHaveLength(2);
    expect(items[0].kind).toBe('group');
    if (items[0].kind === 'group') {
      expect(items[0].key).toBe('group-s1');
      expect(items[0].steps).toHaveLength(4);
      expect(summarizeProbeGroup(items[0].steps)).toBe('Inspected 2 files and searched for “prepareSessionPatchRuntime”');
    }
    expect(items[1]).toEqual({ kind: 'step', step: steps[4] });
  });

  it('does not fold a single probe plus a thought into a group', () => {
    const items = groupSteps([thought('t1'), step('r1', 'read', { path: 'notes.md' })]);
    expect(items.map((item) => item.kind)).toEqual(['step', 'step']);
  });

  it('uses agent narration and edits as phase boundaries', () => {
    const steps: WorkStep[] = [
      step('r1', 'read', { path: 'a.ts' }),
      step('r2', 'read', { path: 'b.ts' }),
      said('m1', 'Found the bug, editing now.'),
      step('e1', 'edit', { path: 'a.ts' }),
      step('r3', 'read', { path: 'c.ts' }),
      step('r4', 'read', { path: 'd.ts' }),
    ];

    const items = groupSteps(steps);
    expect(items.map((item) => item.kind)).toEqual(['group', 'step', 'step', 'group']);
    if (items[0].kind === 'group') expect(summarizeProbeGroup(items[0].steps)).toBe('Read 2 files');
    if (items[3].kind === 'group') expect(summarizeProbeGroup(items[3].steps)).toBe('Read 2 files');
  });

  it('keeps the group key anchored to its first step as more probes finish', () => {
    const first = groupSteps([step('r1', 'read', { path: 'a.ts' }), step('r2', 'read', { path: 'b.ts' })]);
    const next = groupSteps([step('r1', 'read', { path: 'a.ts' }), step('r2', 'read', { path: 'b.ts' }), step('r3', 'read', { path: 'c.ts' })]);
    expect(first[0].kind === 'group' && first[0].key).toBe('group-r1');
    expect(next[0].kind === 'group' && next[0].key).toBe('group-r1');
  });

  it('names repeated reads of the same file once and handles unnamed reads cleanly', () => {
    expect(summarizeProbeGroup([step('r1', 'read', { path: 'src/a.ts' }), step('r2', 'read', { path: 'src/a.ts' })])).toBe('Read a.ts');
    expect(summarizeProbeGroup([step('r1', 'read', {}), step('g1', 'grep', { pattern: 'foo' })])).toBe('Read a file and searched for “foo”');
  });

  it('counts files by their path, not by their name', () => {
    const read = (path: string) => step(path, 'read', { path });
    const run = (command: string, more: Record<string, unknown> = {}) => step(command, 'exec', { command, ...more });
    expect(summarizeProbeGroup([read('src/a/index.ts'), read('src/b/index.ts'), read('src/c.ts')])).toBe('Read 3 files');
    expect(summarizeProbeGroup([read('src/a.ts'), read('./src//a.ts'), run('cat src/a.ts'), run('cd src && cat a.ts'), run('cat a.ts', { workdir: 'src' })])).toBe('Read a.ts');
    expect(summarizeProbeGroup([run('cat a.ts b.ts'), read('c.ts')])).toBe('Read 3 files');
    expect(summarizeProbeGroup([run('sed -n 1,9p x/a.ts; sed -n 1,9p y/a.ts'), read('c.ts')])).toBe('Read 3 files');
    expect(summarizeProbeGroup([run('cat src/*.ts'), read('c.ts')])).toBe('Read some files');
    expect(summarizeProbeGroup([step('1', 'read'), step('2', 'read'), read('c.ts')])).toBe('Read 3 files');
    const inspect = (path: string) => run(`python3 - <<'PY'\nprint(open('${path}').read())\nPY`);
    expect(summarizeProbeGroup([inspect('/w/a/data.json'), inspect('/w/b/data.json')])).toBe('Inspected 2 files');
  });

  it('counts pages by their address, and says what other tools were for', () => {
    const page = (url: string) => step(url, 'web_fetch', { url });
    expect(summarizeProbeGroup([page('https://example.com/a'), page('https://example.com/b')])).toBe('Opened 2 pages');
    expect(summarizeProbeGroup([page('https://example.com/a'), page('https://example.com/a')])).toBe('Opened example.com');
    expect(summarizeProbeGroup([step('1', 'read', { path: 'a.ts' }), step('2', 'view_image', { path: 'b.png' })])).toBe('Read a.ts and looked at an image');
  });

  it('leaves a step the operator holds where it is, and folds nothing around it that was not folded', () => {
    const steps = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((key) => step(key, 'read', { path: `${key}.ts` }));
    const isHeld = ({ key }: WorkStep) => key === 'd';
    expect(groupSteps(steps, undefined, { isHeld }).map((item) => (item.kind === 'group' ? item.steps.length : item.step.key))).toEqual([3, 'd', 3]);
    expect(groupSteps(steps, undefined, { minCalls: 3, avoidSingleGroup: true, isHeld }).map((item) => item.kind)).toEqual(Array(7).fill('step'));
    expect(groupSteps(steps, undefined, { nameOf: ({ key }) => `call-${key}` })[0]).toMatchObject({ key: 'group-call-a' });
  });

  it('keeps python inspections separate from file-read counts and caps group headlines at two clauses', () => {
    const steps: WorkStep[] = [
      step('r1', 'read', { Path: 'src/stepGroups.ts' }),
      step('r2', 'read', { Path: 'src/ToolInUse.tsx' }),
      step('g1', 'exec', { command: 'timeout 30 grep -rn "summarizeProbeGroup" src' }),
      step('p1', 'exec', { command: "python3 - <<'PY'\nimport json\nprint(json.load(open('package.json')))\nPY" }),
      step('l1', 'exec', { command: 'git log -3 --oneline' }),
    ];
    expect(summarizeProbeGroup(steps)).toBe('Read 2 files and searched for “summarizeProbeGroup”');
  });
});
