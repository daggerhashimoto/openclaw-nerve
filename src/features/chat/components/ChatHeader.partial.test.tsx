/** The chat header's optional buttons follow the methods the connected Gateway lists. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { ChatHeader } from './ChatHeader';
import { ModelEffortMenus } from './ModelEffortMenus';
import { useModelEffort } from './useModelEffort';
import { publishGatewayMethods } from '@/lib/gatewayMethods';

vi.mock('./useModelEffort', () => ({ useModelEffort: vi.fn() }));

const hook = {
  modelOptions: [{ value: 'stub/model-1', label: 'Model 1' }],
  effortOptions: [{ value: 'low', label: 'Low' }],
  selectedModel: 'stub/model-1',
  selectedModelLabel: 'Model 1',
  selectedEffort: 'low',
  selectedEffortLabel: 'Low',
  handleModelChange: vi.fn(),
  handleEffortChange: vi.fn(),
  controlsDisabled: false,
  uiError: null,
};

function renderHeader(unavailable = false) {
  vi.mocked(useModelEffort).mockReturnValue({
    ...hook,
    modelChangeUnavailable: unavailable,
    effortChangeUnavailable: unavailable,
  } as unknown as ReturnType<typeof useModelEffort>);
  render(<ChatHeader title="Stub" onReset={() => {}} onCall={() => {}} menus={<ModelEffortMenus />} />);
}

describe('ChatHeader on a partial gateway', () => {
  afterEach(() => { act(() => publishGatewayMethods(null)); });

  it.each([
    ['lists them', new Set(['sessions.reset', 'sessions.patch', 'talk.catalog', 'talk.client.create'])],
    ['sends no list', null],
  ])('offers Reset and Call when the gateway %s', (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    renderHeader();
    expect(screen.getByRole('button', { name: 'Reset the chat' })).toBeInTheDocument();
    expect(screen.getByTestId('chat-call-button')).toBeInTheDocument();
  });

  it('hides Reset without sessions.reset and Call without talk.*, and titles the selects the gateway cannot change', () => {
    act(() => publishGatewayMethods(new Set(['chat.send', 'chat.history'])));
    renderHeader(true);
    expect(screen.queryByRole('button', { name: 'Reset the chat' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-call-button')).not.toBeInTheDocument();
    expect(screen.getAllByTitle('Not available on this gateway').length).toBeGreaterThan(0);
  });
});
