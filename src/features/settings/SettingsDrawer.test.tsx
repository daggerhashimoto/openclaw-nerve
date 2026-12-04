import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { SettingsDrawer } from './SettingsDrawer';
import { ConfirmDialog } from '@/components/ConfirmDialog';

vi.mock('@/features/system/HostTab', () => ({
  HostTab: () => <section aria-label="Host readout" />,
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

describe('SettingsDrawer Host tab', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.6.0');
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gives the host a tab of its own, and Connection no longer reads it', () => {
    renderDrawer();

    expect(screen.getByRole('tab', { name: 'Connection', selected: true })).toBeInTheDocument();
    expect(screen.queryByLabelText('Host readout')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Host' }));
    expect(screen.getByRole('tab', { name: 'Host', selected: true })).toBeInTheDocument();
    expect(screen.getByLabelText('Host readout')).toBeInTheDocument();
  });

  it('opens on the Host tab from the status bar readout', () => {
    localStorage.setItem('nerve:settings-category', 'appearance');

    renderDrawer({ focus: { id: 3, section: 'host' } });

    expect(screen.getByRole('tab', { name: 'Host', selected: true })).toBeInTheDocument();
    expect(screen.getByLabelText('Host readout')).toBeInTheDocument();
  });

  it('lets the operator pick another tab after landing on Host, until the next request', () => {
    const first = { id: 1, section: 'host' as const };
    const { rerender } = renderDrawer({ focus: first });

    fireEvent.click(screen.getByRole('tab', { name: 'Appearance' }));
    rerender(drawer({ focus: first }));
    expect(screen.getByText('Appearance panel')).toBeInTheDocument();

    rerender(drawer({ focus: { id: 2, section: 'host' } }));
    expect(screen.getByRole('tab', { name: 'Host', selected: true })).toBeInTheDocument();
  });

  it('keeps Host open while the gateway is down, since Nerve itself answers it', () => {
    localStorage.setItem('nerve:settings-category', 'host');

    renderDrawer({ connectionState: 'disconnected' });

    expect(screen.getByRole('tab', { name: 'Host', selected: true })).toBeEnabled();
    expect(screen.getByLabelText('Host readout')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Appearance' })).toBeDisabled();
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
