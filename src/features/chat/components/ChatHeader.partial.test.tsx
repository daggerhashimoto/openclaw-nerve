/** The chat header's optional buttons follow the methods the connected Gateway lists. */
import { describe, it, expect, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { ChatHeader } from './ChatHeader';
import { publishGatewayMethods } from '@/lib/gatewayMethods';

function renderHeader() {
  render(<ChatHeader title="Stub" onReset={() => {}} onCall={() => {}} />);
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

  it('hides Reset without sessions.reset and Call without talk.*', () => {
    act(() => publishGatewayMethods(new Set(['chat.send', 'chat.history'])));
    renderHeader();
    expect(screen.queryByRole('button', { name: 'Reset the chat' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-call-button')).not.toBeInTheDocument();
  });
});
