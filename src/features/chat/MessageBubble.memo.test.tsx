import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MessageBubble } from './MessageBubble';
import { ToolCallBlock } from './ToolCallBlock';
import { ToolGroupBlock } from './components/ToolGroupBlock';
import type { ChatMsg } from './types';

function makeMsg(overrides: Partial<ChatMsg> = {}): ChatMsg {
  return {
    role: 'assistant',
    html: '<p>Hello</p>',
    rawText: 'Hello',
    timestamp: new Date('2026-01-01T12:00:00Z'),
    ...overrides,
  };
}

describe('React.memo comparators for chat message blocks', () => {
  it('re-renders MessageBubble when index, intermediate, isVoice, or images reference changes', () => {
    const onToggleCollapse = vi.fn();
    const onToggleMemory = vi.fn();
    const baseMsg = makeMsg({
      role: 'user',
      rawText: 'Voice prompt',
      isVoice: false,
      images: [{ mimeType: 'image/png', content: 'AAA', preview: 'data:image/png;base64,AAA', name: 'first.png' }],
    });

    const { rerender, container } = render(
      <MessageBubble
        msg={baseMsg}
        index={1}
        isCollapsed={false}
        isMemoryCollapsed={true}
        onToggleCollapse={onToggleCollapse}
        onToggleMemory={onToggleMemory}
      />,
    );

    expect(container.querySelector('img[alt="first.png"]')).toBeInTheDocument();

    // Update images with a new reference of the same length
    const replacedImageMsg = {
      ...baseMsg,
      isVoice: true,
      images: [{ mimeType: 'image/png', content: 'BBB', preview: 'data:image/png;base64,BBB', name: 'second.png' }],
    };
    rerender(
      <MessageBubble
        msg={replacedImageMsg}
        index={4}
        isCollapsed={false}
        isMemoryCollapsed={true}
        onToggleCollapse={onToggleCollapse}
        onToggleMemory={onToggleMemory}
      />,
    );

    expect(container.querySelector('img[alt="second.png"]')).toBeInTheDocument();

    // Update intermediate flag on an assistant message
    const assistantMsg = makeMsg({ intermediate: false });
    rerender(
      <MessageBubble
        msg={assistantMsg}
        index={5}
        isCollapsed={false}
        isMemoryCollapsed={true}
        onToggleCollapse={onToggleCollapse}
        onToggleMemory={onToggleMemory}
      />,
    );
    const beforeClass = container.firstElementChild?.className ?? '';
    rerender(
      <MessageBubble
        msg={{ ...assistantMsg, intermediate: true }}
        index={5}
        isCollapsed={false}
        isMemoryCollapsed={true}
        onToggleCollapse={onToggleCollapse}
        onToggleMemory={onToggleMemory}
      />,
    );
    expect(container.firstElementChild?.className).not.toBe(beforeClass);
  });

  it('re-renders ToolCallBlock when index changes so collapse toggles the new index', () => {
    const onToggleCollapse = vi.fn();
    const msg = makeMsg({ role: 'tool', html: 'read foo.ts', rawText: 'read foo.ts' });

    const { rerender } = render(
      <ToolCallBlock
        msg={msg}
        index={2}
        isCollapsed={true}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    rerender(
      <ToolCallBlock
        msg={msg}
        index={7}
        isCollapsed={true}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    fireEvent.click(screen.getByRole('button'));
    expect(onToggleCollapse).toHaveBeenCalledWith(7);
  });

  it('re-renders ToolGroupBlock when index changes so collapse toggles the new index', () => {
    const onToggleCollapse = vi.fn();
    const msg = makeMsg({
      role: 'tool',
      toolGroup: [
        { html: 'read a.ts', rawText: 'read a.ts', preview: 'read a.ts' },
        { html: 'read b.ts', rawText: 'read b.ts', preview: 'read b.ts' },
      ],
    });

    const { rerender } = render(
      <ToolGroupBlock
        msg={msg}
        index={1}
        isCollapsed={true}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    rerender(
      <ToolGroupBlock
        msg={msg}
        index={9}
        isCollapsed={true}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /used 2 tools/i }));
    expect(onToggleCollapse).toHaveBeenCalledWith(9);
  });
});
