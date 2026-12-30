import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AgentKey, AgentKeyButton } from './AgentKey';
import { AgentIdentityProvider, type AgentIdentityIcons } from '@/features/identity/agentIdentity';
import { Play } from 'lucide-react';

const ICONS: AgentIdentityIcons = {
  ada: { emoji: '🦊' },
  bruno: { avatarUrl: '/api/agent-avatar?path=%2Favatar%2Fbruno' },
  nora: { avatarUrl: '/api/agent-avatar?path=%2Favatar%2Fmissing' },
};

function renderKey(props: Parameters<typeof AgentKey>[0]) {
  return render(
    <AgentIdentityProvider value={ICONS}>
      <AgentKey {...props} />
    </AgentIdentityProvider>,
  );
}

describe('AgentKey identity icons', () => {
  it('renders the avatar image and keeps the accessible name on the key', () => {
    renderKey({ name: 'Bruno', letters: 'B', agentId: 'bruno' });
    const key = screen.getByRole('img', { name: 'Bruno' });
    expect(key).toHaveAttribute('data-icon', 'image');
    expect(key.querySelector('img')).toHaveAttribute('src', '/api/agent-avatar?path=%2Favatar%2Fbruno');
  });

  it('renders the emoji when there is no avatar', () => {
    renderKey({ name: 'Ada', letters: 'A', agentId: 'ada' });
    const key = screen.getByRole('img', { name: 'Ada' });
    expect(key).toHaveAttribute('data-icon', 'text');
    expect(screen.getByText('🦊')).toBeInTheDocument();
  });

  it('falls back to letters when the image fails to load, and resets when the source changes', () => {
    const { container, rerender } = render(
      <AgentIdentityProvider value={ICONS}>
        <AgentKey name="Nora" letters="N" agentId="nora" />
      </AgentIdentityProvider>,
    );
    const image = container.querySelector('img');
    expect(image).not.toBeNull();
    fireEvent.error(image!);
    const key = container.querySelector('.agent-key')!;
    expect(key).not.toHaveAttribute('data-icon');
    expect(key).toHaveTextContent('N');

    const revisedUrl = '/api/agent-avatar?path=%2Favatar%2Fnora%3Fv%3D2';
    rerender(
      <AgentIdentityProvider value={{ nora: { avatarUrl: revisedUrl } }}>
        <AgentKey name="Nora" letters="N" agentId="nora" />
      </AgentIdentityProvider>,
    );
    expect(screen.getByRole('img', { name: 'Nora' }).querySelector('img')).toHaveAttribute('src', revisedUrl);
  });

  it('falls back to the emoji before letters when an image fails', () => {
    const view = render(
      <AgentKey name="Nora" letters="N" icon={{ avatarUrl: '/api/agent-avatar?path=%2Favatar%2Fnora', emoji: '🪷' }} />,
    );
    fireEvent.error(view.container.querySelector('img')!);
    expect(screen.getByRole('img', { name: 'Nora' })).toHaveTextContent('🪷');
    expect(view.container.querySelector('img')).toBeNull();
  });

  it('tries a picture that failed again with the next answer of the gateway', () => {
    const avatarUrl = '/api/agent-avatar?path=%2Favatar%2Fnora';
    const view = (icons: Record<string, { avatarUrl: string }>) => (
      <AgentIdentityProvider value={icons}><AgentKey name="Nora" letters="N" agentId="nora" /></AgentIdentityProvider>
    );
    const { container, rerender } = render(view({ nora: { avatarUrl } }));
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    rerender(view({ nora: { avatarUrl } }));
    expect(container.querySelector('img')).toHaveAttribute('src', avatarUrl);
  });

  it('keeps the failure status accessible when an image replaces the letters', () => {
    renderKey({ name: 'Bruno', letters: 'B', agentId: 'bruno', state: 'error' });
    const key = screen.getByRole('img', { name: 'Bruno, failed' });
    expect(key).toHaveAttribute('data-state', 'error');
    expect(key).toHaveAttribute('data-icon', 'image');
  });

  it('shows plain letters with no provider, as before', () => {
    render(<AgentKey name="Ada" letters="A" agentId="ada" />);
    expect(screen.getByRole('img', { name: 'Ada' })).toHaveTextContent('A');
  });

  it('keeps the action name and handles clicks on the emoji face', () => {
    const onClick = vi.fn();
    render(
      <AgentIdentityProvider value={ICONS}>
        <AgentKeyButton name="Ada" letters="A" agentId="ada" act={<Play size={12} />} aria-label="Open Ada's chat" onClick={onClick} />
      </AgentIdentityProvider>,
    );
    expect(screen.getByRole('button', { name: "Open Ada's chat" })).toHaveTextContent('🦊');
    fireEvent.click(screen.getByText('🦊'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('prefers an explicit icon over the looked-up one, and lets it go again', () => {
    const view = render(
      <AgentIdentityProvider value={ICONS}>
        <AgentKey name="Ada" letters="A" agentId="ada" icon={{ emoji: '🐙' }} />
      </AgentIdentityProvider>,
    );
    expect(screen.getByRole('img', { name: 'Ada' })).toHaveTextContent('🐙');
    view.rerender(
      <AgentIdentityProvider value={ICONS}>
        <AgentKey name="Ada" letters="A" agentId="ada" />
      </AgentIdentityProvider>,
    );
    expect(screen.getByRole('img', { name: 'Ada' })).toHaveTextContent('🦊');
  });

  it('marks the key as decorative without a label when asked', () => {
    renderKey({ name: 'Bruno', letters: 'B', agentId: 'bruno', decorative: true });
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('img', { name: /Bruno/ })).toBeNull();
    expect(screen.queryByTitle('Bruno')).toBeNull();
  });
});
