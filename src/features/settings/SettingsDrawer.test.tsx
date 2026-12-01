import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { SettingsDrawer } from './SettingsDrawer';
import { ConfirmDialog } from '@/components/ConfirmDialog';

const hostProps: Array<{ scrollRequest?: number }> = [];

vi.mock('@/features/system/HostSection', () => ({
  HostSection: (props: { scrollRequest?: number }) => {
    hostProps.push(props);
    return <section aria-label="Host section" />;
  },
}));
vi.mock('./AudioSettings', () => ({ AudioSettings: () => <div>Audio panel</div> }));
vi.mock('./AppearanceSettings', () => ({ AppearanceSettings: () => <div>Appearance panel</div> }));
vi.mock('@/pwa/InstallAppRow', () => ({ InstallAppRow: () => null }));
vi.mock('@/push/NotificationsRow', () => ({ NotificationsSettings: () => null }));

function drawer(props: Partial<ComponentProps<typeof SettingsDrawer>> = {}) {
  const base: ComponentProps<typeof SettingsDrawer> = {
    open: true,
    onClose: vi.fn(),
    gatewayUrl: 'ws://127.0.0.1:18789',
    gatewayToken: '',
    onUrlChange: vi.fn(),
    onTokenChange: vi.fn(),
    onReconnect: vi.fn(),
    connectionState: 'connected',
    soundEnabled: false,
    onToggleSound: vi.fn(),
    uiSoundVolume: 1,
    onUiSoundVolumeChange: vi.fn(),
    ttsProvider: 'edge',
    ttsModel: '',
    onTtsProviderChange: vi.fn(),
    onTtsModelChange: vi.fn(),
    sttProvider: 'local',
    sttInputMode: 'hybrid',
    sttModel: 'base',
    onSttProviderChange: vi.fn(),
    onSttInputModeChange: vi.fn(),
    onSttModelChange: vi.fn(),
    wakeWordEnabled: false,
    onToggleWakeWord: vi.fn(),
    liveTranscriptionPreview: false,
    onToggleLiveTranscriptionPreview: vi.fn(),
  };
  return <SettingsDrawer {...base} {...props} />;
}

function renderDrawer(props: Partial<ComponentProps<typeof SettingsDrawer>> = {}) {
  return render(drawer(props));
}

describe('SettingsDrawer host section', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.6.0');
    localStorage.clear();
    hostProps.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('puts the Host section at the end of the Connection tab', () => {
    renderDrawer();

    expect(screen.getByRole('tab', { name: 'Connection', selected: true })).toBeInTheDocument();
    expect(screen.getByLabelText('Host section')).toBeInTheDocument();
    expect(hostProps.at(-1)!.scrollRequest).toBeUndefined();
  });

  it('does not read the host on any other tab', () => {
    localStorage.setItem('nerve:settings-category', 'appearance');

    renderDrawer();

    expect(screen.getByText('Appearance panel')).toBeInTheDocument();
    expect(screen.queryByLabelText('Host section')).not.toBeInTheDocument();
  });

  it('moves to Connection and asks for the Host section when opened from the status bar', () => {
    localStorage.setItem('nerve:settings-category', 'appearance');

    renderDrawer({ focus: { id: 3, section: 'host' } });

    expect(screen.getByRole('tab', { name: 'Connection', selected: true })).toBeInTheDocument();
    expect(screen.getByLabelText('Host section')).toBeInTheDocument();
    expect(hostProps.at(-1)!.scrollRequest).toBe(3);
  });

  it('lets the operator pick another tab after landing on the Host section', () => {
    const focus = { id: 1, section: 'host' as const };
    const { rerender } = renderDrawer({ focus });
    expect(screen.getByLabelText('Host section')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Appearance' }));
    rerender(drawer({ focus }));

    expect(screen.getByText('Appearance panel')).toBeInTheDocument();
    expect(screen.queryByLabelText('Host section')).not.toBeInTheDocument();
  });

  it('scrolls to the Host section once per request, not every time Connection shows again', () => {
    const focus = { id: 7, section: 'host' as const };
    const { rerender } = renderDrawer({ focus });
    expect(hostProps.at(-1)!.scrollRequest).toBe(7);

    fireEvent.click(screen.getByRole('tab', { name: 'Appearance' }));
    rerender(drawer({ focus }));
    fireEvent.click(screen.getByRole('tab', { name: 'Connection' }));
    rerender(drawer({ focus }));

    expect(screen.getByLabelText('Host section')).toBeInTheDocument();
    expect(hostProps.at(-1)!.scrollRequest).toBeUndefined();
  });

  it('does not scroll when Settings opens plainly after a Host visit', () => {
    const { rerender } = renderDrawer({ focus: { id: 1, section: 'host' } });
    rerender(drawer({ open: false, focus: null }));
    rerender(drawer({ open: true, focus: null }));

    expect(hostProps.at(-1)!.scrollRequest).toBeUndefined();
  });
});

describe('SettingsDrawer Escape', () => {
  const pressEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.6.0');
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('closes on Escape and marks the key used, so the app does not also stop a reply', () => {
    const onClose = vi.fn();
    renderDrawer({ onClose });
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(event);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('closes the confirm opened over Settings first and leaves Settings open', () => {
    // The gateway restart confirm opens from inside Settings, so its listener comes second.
    const onClose = vi.fn();
    const onCancel = vi.fn();
    const confirm = (open: boolean) => (
      <ConfirmDialog open={open} title="Restart OpenClaw gateway" message="Continue?" onConfirm={vi.fn()} onCancel={onCancel} />
    );
    const { rerender } = render(<>{drawer({ onClose })}{confirm(true)}</>);

    pressEscape();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    rerender(<>{drawer({ onClose })}{confirm(false)}</>);
    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when a picker inside it already used the Escape', () => {
    const onClose = vi.fn();
    renderDrawer({ onClose });
    const picker = screen.getByRole('tab', { name: 'Appearance' });
    picker.addEventListener('keydown', (event) => event.preventDefault());
    fireEvent.keyDown(picker, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
