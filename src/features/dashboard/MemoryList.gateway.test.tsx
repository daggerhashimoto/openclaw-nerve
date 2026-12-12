/**
 * The Memory panel on a workspace that is not on this host: managed here when the connected gateway
 * serves the agent's memory files itself (it lists agents.files.get and agents.files.set and is not
 * OpenClaw, which announces its server capabilities at connect); the sandbox notice otherwise, as
 * before, for an OpenClaw sandbox and for a gateway that does not list the file methods.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { publishGatewayAnnouncesCapabilities, publishGatewayMethods } from '@/lib/gatewayMethods';
import { MemoryList } from './MemoryList';

const FILES = ['chat.send', 'chat.history', 'agents.files.list', 'agents.files.get', 'agents.files.set'];
const MEMORIES = [{ type: 'section' as const, text: 'Notes' }, { type: 'item' as const, text: 'Shaun prefers terse replies' }];

function connect(methods: string[] | null, announcesCapabilities: boolean) {
  act(() => {
    publishGatewayAnnouncesCapabilities(announcesCapabilities);
    publishGatewayMethods(methods ? new Set(methods) : null);
  });
}

function renderPanel(remoteWorkspace: boolean) {
  render(<MemoryList agentId="hermes" memories={MEMORIES} onRefresh={vi.fn()} remoteWorkspace={remoteWorkspace} />);
}

describe('MemoryList on a workspace the gateway keeps', () => {
  afterEach(() => connect(null, false));

  it('manages memory when the gateway lists the file methods and is not OpenClaw', () => {
    connect(FILES, false);
    renderPanel(true);
    expect(screen.queryByText('Sandboxed workspace')).not.toBeInTheDocument();
    expect(screen.getByText('Notes')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /add new memory/i }).length).toBeGreaterThan(0);
  });

  it('keeps the sandbox notice for OpenClaw, which lists the same methods and announces its capabilities', () => {
    connect(FILES, true);
    renderPanel(true);
    expect(screen.getByText('Sandboxed workspace')).toBeInTheDocument();
    expect(screen.queryByText('Notes')).not.toBeInTheDocument();
  });

  it('keeps the sandbox notice for a gateway that sends no method list (an older OpenClaw)', () => {
    connect(null, false);
    renderPanel(true);
    expect(screen.getByText('Sandboxed workspace')).toBeInTheDocument();
  });

  it('keeps the sandbox notice for a gateway that reads agent files but does not write them', () => {
    connect(FILES.filter((m) => m !== 'agents.files.set'), false);
    renderPanel(true);
    expect(screen.getByText('Sandboxed workspace')).toBeInTheDocument();
  });

  it('says not available for a gateway without agent files at all', () => {
    connect(['chat.send', 'chat.history'], false);
    renderPanel(true);
    expect(screen.getByText('Not available on this gateway')).toBeInTheDocument();
  });

  it('shows the local panel as before for a workspace on this host, whatever the gateway', () => {
    connect(FILES, true);
    renderPanel(false);
    expect(screen.getByText('Notes')).toBeInTheDocument();
    expect(screen.queryByText('Sandboxed workspace')).not.toBeInTheDocument();
  });
});
