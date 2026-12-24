import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ComponentProps } from 'react';
import { SettingsDrawer } from './SettingsDrawer';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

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

describe('Models in Settings', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.6.0');
    localStorage.clear();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is a tab only where there is a page for it', () => {
    localStorage.setItem('nerve:settings-category', 'models');
    const { rerender } = renderDrawer();
    expect(screen.queryByRole('tab', { name: 'Models' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Connection', selected: true })).toBeInTheDocument();

    rerender(drawer({ models: <p>Every model</p> }));
    expect(screen.getByRole('tab', { name: 'Models', selected: true })).toBeInTheDocument();
    expect(screen.getByText('Every model')).toBeInTheDocument();
  });

  it('can have the whole window, and no other tab can', () => {
    renderDrawer({ models: <p>Every model</p>, focus: { id: 1, section: 'models' } });
    const page = screen.getByRole('dialog', { name: 'Settings' });
    fireEvent.click(screen.getByRole('button', { name: 'Use the whole window' }));
    expect(page).toHaveAttribute('data-whole');
    fireEvent.click(screen.getByRole('tab', { name: 'Appearance' }));
    expect(page).not.toHaveAttribute('data-whole');
    expect(screen.queryByRole('button', { name: 'Use the whole window' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Models' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to the side' }));
    expect(page).not.toHaveAttribute('data-whole');
  });

  it('marks the tab while changes wait there, and stays open when Escape was used inside', () => {
    const onClose = vi.fn();
    const inside = (event: KeyboardEvent) => event.preventDefault();
    renderDrawer({ models: <p>Every model</p>, unsavedModels: 2, onClose });
    expect(within(screen.getByRole('tab', { name: /Models/ })).getByRole('img', { name: 'not saved' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Models/ }));
    expect(screen.queryByRole('img', { name: 'not saved' })).toBeNull();
    // The page listens later than Settings does, and still has its turn first
    document.addEventListener('keydown', inside);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    document.removeEventListener('keydown', inside);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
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

  it('opens on the Connection tab when focus targets advanced', () => {
    localStorage.setItem('nerve:settings-category', 'appearance');
    renderDrawer({ focus: { id: 7, section: 'advanced' } });
    expect(screen.getByRole('tab', { name: 'Connection', selected: true })).toBeInTheDocument();
  });

  it('makes the tab strip horizontally scrollable with 44px mobile touch targets', () => {
    renderDrawer();
    const tablist = screen.getByRole('tablist', { name: 'Settings categories' });
    // tab-strip scrolls sideways, and its tabs are 44 high for a finger (styles/parts.css)
    expect(tablist).toHaveClass('tab-strip');
    for (const tab of screen.getAllByRole('tab')) expect(tab).toHaveClass('tab-strip-tab');
  });

  it('restores trigger focus on close and skips disabled tabs in the focus trap', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const { rerender } = renderDrawer({ connectionState: 'disconnected' });
    const closeBtn = screen.getByRole('button', { name: 'Close settings' });
    expect(closeBtn).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).not.toBeDisabled();

    rerender(drawer({ open: false, connectionState: 'disconnected' }));
    expect(trigger).toHaveFocus();
    trigger.remove();
  });
});

describe('SettingsDrawer focus trap under a confirmation', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.6.0');
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lets Tab move from Cancel to Restart in the restart confirmation opened from Settings', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    // As in the app: Connection -> Restart opens the confirmation, rendered after the drawer.
    function Harness() {
      const [confirmOpen, setConfirmOpen] = useState(false);
      return (
        <>
          {drawer({ onGatewayRestart: () => setConfirmOpen(true) })}
          <ConfirmDialog
            open={confirmOpen}
            title="Restart OpenClaw gateway"
            message="This will briefly interrupt gateway connectivity. Continue?"
            confirmLabel="Restart"
            cancelLabel="Cancel"
            onConfirm={onConfirm}
            onCancel={() => setConfirmOpen(false)}
            variant="warning"
          />
        </>
      );
    }
    render(<Harness />);

    const openRestart = screen.getByRole('button', { name: 'Restart' });
    await user.click(openRestart);
    const confirm = screen.getByRole('alertdialog', { name: 'Restart OpenClaw gateway' });
    const cancel = within(confirm).getByRole('button', { name: 'Cancel' });
    const restart = within(confirm).getByRole('button', { name: 'Restart' });
    expect(cancel).toHaveFocus();

    await user.tab();
    expect(restart).toHaveFocus();
    // The confirmation's own trap wraps, and Settings behind it does not take focus.
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(restart).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // With the confirmation closed, Settings is the active modal again and pulls stray focus back in.
    await user.click(cancel);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(openRestart).toHaveFocus();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Close settings' })).toHaveFocus();
    outside.remove();
  });

  it('lets Tab advance inside a Radix DialogContent (such as Voice phrases) opened over Settings', async () => {
    const user = userEvent.setup();
    function RadixHarness() {
      const [modalOpen, setModalOpen] = useState(true);
      return (
        <>
          {drawer()}
          <Dialog open={modalOpen} onOpenChange={setModalOpen}>
            <DialogContent>
              <DialogTitle>Voice phrases</DialogTitle>
              <DialogDescription>Configure phrases</DialogDescription>
              <input aria-label="Wake phrase" />
              <button type="button">Save phrases</button>
            </DialogContent>
          </Dialog>
        </>
      );
    }

    render(<RadixHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Voice phrases' });
    const wakeInput = within(dialog).getByLabelText('Wake phrase');
    const saveBtn = within(dialog).getByRole('button', { name: 'Save phrases' });
    const closeSettingsBtn = screen.getByRole('button', { name: 'Close settings', hidden: true });

    wakeInput.focus();
    expect(wakeInput).toHaveFocus();

    await user.tab();
    expect(saveBtn).toHaveFocus();
    expect(closeSettingsBtn).not.toHaveFocus();

    // Close the Radix dialog and confirm outside-focus recovery still works when Settings owns focus
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Voice phrases' })).not.toBeInTheDocument();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    await user.tab();
    expect(closeSettingsBtn).toHaveFocus();
    outside.remove();
  });
});
