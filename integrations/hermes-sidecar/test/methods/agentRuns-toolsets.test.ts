/**
 * What the startup warning makes of the API platform's toolsets (pure), from the toolsets list
 * captured from Hermes v1.0.0 (test/fixtures/toolsets.json).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HermesToolset } from '../../src/hermes/skills.js';
import { classifyToolsets, toolsetWarning } from '../../src/methods/agentRuns.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/toolsets.json');
const captured = (JSON.parse(readFileSync(fixture, 'utf8')) as { response: { body: { data: HermesToolset[] } } }).response.body.data;

const toolset = (name: string, enabled = true, tools = ['t']): HermesToolset => ({ name, enabled, tools });

describe('classifyToolsets', () => {
  it('sorts Hermes\' default API toolsets by what one batch of tool calls can do', () => {
    expect(classifyToolsets(captured)).toEqual({
      network: ['web', 'browser', 'vision', 'image_gen', 'connections', 'mobile_device'],
      reads: ['file', 'vision', 'memory', 'session_search', 'mobile_device'],
      lasting: ['file', 'skills', 'memory', 'connections', 'cronjob', 'mobile_device'],
      runs: ['terminal', 'code_execution', 'delegation'],
      unknown: [],
      enabled: ['web', 'browser', 'terminal', 'file', 'code_execution', 'vision', 'image_gen', 'skills', 'todo', 'memory', 'session_search', 'connections', 'delegation', 'cronjob', 'mobile_device'],
    });
  });

  it('leaves out disabled toolsets, ones without tools and harmless ones; names unknown ones', () => {
    const report = classifyToolsets([toolset('web', false), toolset('kanban', true, []), toolset('todo'), toolset('clarify'), toolset('new_thing'), toolset('bad name\nwith a line')]);
    expect(report).toEqual({ network: [], reads: [], lasting: [], runs: [], unknown: ['new_thing', 'a toolset with an unusual name'], enabled: ['todo', 'clarify', 'new_thing', 'a toolset with an unusual name'] });
  });
});

describe('toolsetWarning', () => {
  it('names the risky toolsets, MCP servers and the Hermes setting that narrows them', () => {
    const { message, fields } = toolsetWarning(captured);
    expect(message).toMatch(/one model turn can start a batch of tools before the sidecar stops it/);
    expect(message).toMatch(/reach the network: web, browser/);
    expect(message).toMatch(/MCP servers configured in Hermes are not in that list and reach these runs too/);
    expect(message).toMatch(/Only narrowing platform_toolsets\.api_server in Hermes limits this, and it applies to every API run, chat included/);
    expect(fields).toEqual({
      runs: ['terminal', 'code_execution', 'delegation'],
      network: ['web', 'browser', 'vision', 'image_gen', 'connections', 'mobile_device'],
      reads: ['file', 'vision', 'memory', 'session_search', 'mobile_device'],
      lasting: ['file', 'skills', 'memory', 'connections', 'cronjob', 'mobile_device'],
    });
  });

  it('says when nothing enabled matters, and when the list could not be read', () => {
    expect(toolsetWarning([toolset('todo'), toolset('web', false)]).message).toMatch(/None of the toolsets Hermes enables for API runs \(todo\)/);
    for (const unread of [null, []]) {
      const { message, fields } = toolsetWarning(unread);
      expect(message).toMatch(/could not read which toolsets Hermes gives API runs/);
      expect(fields).toEqual({ toolsets: 'unknown' });
    }
  });
});
