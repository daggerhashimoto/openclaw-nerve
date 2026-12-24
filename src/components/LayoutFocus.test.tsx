import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LayoutFocus } from './LayoutFocus';

/** The frame in short: Files and the side panel stand in other places in the two layouts, the chat does not. */
function Frame({ compact, files = true, tab = 'crons' }: { compact: boolean; files?: boolean; tab?: string }) {
  return (
    <>
      <LayoutFocus compact={compact} />
      {compact && <><button data-opens="agents">Sessions</button><button data-opens="panel">Workspace</button></>}
      {!compact && <div key="column" data-files data-away={files ? undefined : ''}><button data-files-tool>Hide files</button><button>notes.md</button></div>}
      <main id="main-chat">
        {(compact || !files) && <button data-files-tool>Show files</button>}
        <textarea aria-label="Message" />
      </main>
      {!compact && <div className="side-panel" data-tab={tab}><button role="tab" aria-selected="true">Crons</button><input aria-label="Search crons" /></div>}
    </>
  );
}

function crossing(from: string, there: React.ComponentProps<typeof Frame>, back: React.ComponentProps<typeof Frame>) {
  const { rerender } = render(<Frame {...there} />);
  act(() => (screen.queryByLabelText(from) ?? screen.getByText(from)).focus());
  rerender(<Frame {...back} />);
}

describe('LayoutFocus', () => {
  it('goes from a file to the button that brings Files back', () => {
    crossing('notes.md', { compact: false }, { compact: true });
    expect(screen.getByText('Show files')).toHaveFocus();
  });

  it('goes from the side panel to the button of the top bar that opens it', () => {
    crossing('Search crons', { compact: false }, { compact: true });
    expect(screen.getByText('Workspace')).toHaveFocus();
  });

  it('knows the button of the agents', () => {
    crossing('Search crons', { compact: false, tab: 'agents' }, { compact: true });
    expect(screen.getByText('Sessions')).toHaveFocus();
  });

  it('comes back from the top bar to the open tab', () => {
    crossing('Workspace', { compact: true }, { compact: false });
    expect(screen.getByText('Crons')).toHaveFocus();
  });

  it('leaves the focus alone where its place stays', () => {
    crossing('Message', { compact: false }, { compact: true });
    expect(screen.getByLabelText('Message')).toHaveFocus();
  });

  it('takes nothing when the focus was nowhere, or when the layout is the same', () => {
    const { rerender } = render(<Frame compact={false} />);
    rerender(<Frame compact />);
    expect(document.body).toHaveFocus();
    rerender(<Frame compact={false} />);
    act(() => screen.getByText('notes.md').focus());
    rerender(<Frame compact={false} files={false} />);
    expect(screen.getByText('notes.md')).toHaveFocus();
  });
});
