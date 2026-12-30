import { act, fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AgentIdentityProvider } from '@/features/identity/agentIdentity';
import { References, type KnownReferences } from './chipReferences';
import { MarkdownRenderer } from './MarkdownRenderer';

const known = (over: Partial<KnownReferences> = {}): KnownReferences => ({
  agents: new Map([['designer', { id: 'designer', name: 'Dana', letters: 'Da' }], ['main', { id: 'main', name: 'Atlas' }]]),
  skills: new Map([['web-search', { name: 'web-search', emoji: '🔎', description: 'Search the web' }], ['plain', { name: 'plain' }]]),
  wantSkills: vi.fn(),
  ...over,
});

const drawn = (content: string, { references = known(), ...props }: { references?: KnownReferences | null; searchQuery?: string; pathLinkPrefixes?: string[]; pathLinkAliases?: Record<string, string>; onOpenWorkspacePath?: () => void } = {}) => {
  const ui = (value: KnownReferences | null, children: ReactNode) => <References.Provider value={value}>{children}</References.Provider>;
  const view = render(ui(references, <MarkdownRenderer references content={content} {...props} />));
  const chips = () => [...view.container.querySelectorAll('.md-chip')].map((chip) => chip.textContent);
  return { ...view, chips, text: () => view.container.querySelector('p, li')?.textContent };
};

describe('references in a message', () => {
  it('draws a chip for an agent and a skill it knows, and leaves the words exactly as written', () => {
    const written = 'Ask @designer, then use $web-search (or $plain) now.';
    const { container, chips, text } = drawn(written);
    expect(chips()).toEqual(['@designer', '$web-search', '$plain']);
    expect(text()).toBe(written);
    expect(container.querySelector('.md-chip-agent')).toHaveAttribute('title', 'Dana');
    expect(container.querySelector('.md-chip-agent .md-chip-face')).toHaveAttribute('data-mark', 'Da');
    expect(container.querySelector('.md-chip-skill .md-chip-face')).toHaveAttribute('data-mark', '🔎');
  });

  it('leaves unknown names, prices, variables, addresses, links and code plain', () => {
    const { container, chips } = drawn('@ghost $unknown $5 $PATH me@designer https://x.com/@designer `@designer` [@designer](https://x.com) **bold**@designer');
    expect(chips()).toEqual([]);
    expect(container).toHaveTextContent('@ghost $unknown $5 $PATH me@designer');
  });

  it('goes by the character before a reference, also when that one is formatted', () => {
    expect(drawn('**(**@designer) and *[*$web-search]').chips()).toEqual(['@designer', '$web-search']);
    expect(drawn('**Ask *(***@designer)').chips()).toEqual(['@designer']);
    expect(drawn('**bold**@designer me**@designer** `(`@designer [(](https://x.com)@designer').chips()).toEqual([]);
    expect(drawn('one\\\n@designer').chips()).toEqual(['@designer']);
  });

  it.each([
    'obsidian://x/(@designer)', 'obsidian://x/**(**@designer)', 'obsidian://x/**(@designer)**', '**obsidian://x/**(@designer)',
    '*obsidian://x/**(***@designer)', 'obsidian:**//x/(**@designer)', 'obsidian://x/`code`(@designer)', 'obsidian://x/**a**/~~b~~/*(*$web-search)',
  ])('keeps a reference within a URL plain, through its formatting: %s', (written) => {
    expect(drawn(written).chips()).toEqual([]);
    expect(drawn(`- first\n\n- ${written}`).chips()).toEqual([]);
    expect(drawn(`${written} then **(**@main)`).chips()).toEqual(['@main']);
  });

  it('ends a URL at white space, also within formatting and at a line break', () => {
    expect(drawn('obsidian://x/ **(**@designer)').chips()).toEqual(['@designer']);
    expect(drawn('obsidian://x/**a (**@designer)').chips()).toEqual(['@designer']);
    expect(drawn('**obsidian://x/ (**@designer)').chips()).toEqual(['@designer']);
    expect(drawn('obsidian://x/\\\n(@designer)').chips()).toEqual(['@designer']);
    expect(drawn('| a | b |\n| - | - |\n| obsidian://x/ | (@designer) |').chips()).toEqual(['@designer']);
    expect(drawn('obsidian://x/\n\n(@designer)').chips()).toEqual(['@designer']);
  });

  it.each([
    '**@main**frame', '@main**frame**', '***@main**fr*ame', '*@main*~~-frame~~', '**@ma**in', '@**main**', '**@main**é',
    '**$web-search**-private', '$web-search**private**', '*$web*-search', '**$web-search**:private', '**$web-search:***:private*',
  ])('draws no chip for a name that goes on through its formatting: %s', (written) => {
    const { chips, container } = drawn(written);
    expect(container.textContent).not.toMatch(/[*~]/);
    expect(chips()).toEqual([]);
    expect(drawn(`- first\n\n- ${written}`).chips()).toEqual([]);
    expect(drawn(`${written} and **@designer**`).chips()).toEqual(['@designer']);
  });

  it.each([
    ['**@main** frame', '@main'], ['**@main**, *then*', '@main'], ['**@main**.', '@main'], ['(**@main**)', '@main'], ['**@main**’s', '@main'],
    ['**@main**: yes', '@main'], ['**@main**:yes', '@main'], ['**@main**** @ghost**', '@main'], ['**@main**\\\nframe', '@main'], ['**@main**\nframe', '@main'],
    ['**$web-search** private', '$web-search'], ['**$web-search**: private', '$web-search'], ['**$web-search:** private', '$web-search'],
    ['*$web-search*:**:**', '$web-search'], ['**$web-search**, *then*', '$web-search'], ['**$web-search**?', '$web-search'],
    ['**@main**`frame`', '@main'], ['**@main**[1](https://x.com)', '@main'],
  ])('keeps the chip of a name that ends with its formatting: %s', (written, name) => {
    expect(drawn(written).chips()).toEqual([name]);
    expect(drawn(`- first\n\n- ${written}`).chips()).toEqual([name]);
  });

  it('ends a name with its block', () => {
    expect(drawn('- one\n\n  | a | b |\n  | - | - |\n  | @main | frame |').chips()).toEqual(['@main']);
    expect(drawn('- @main\n  - frame\n  - @designer\n- frame').chips()).toEqual(['@main', '@designer']);
    expect(drawn('- one\n\n  <details><summary>@main</summary>frame</details>').chips()).toEqual(['@main']);
  });

  it('sees that a name goes on where a match of a search or a link to a file cuts the text', () => {
    expect(drawn('- one\n\n- @mainframe now', { searchQuery: 'frame now' }).chips()).toEqual([]);
    expect(drawn('- one\n\n- **@main**frame', { searchQuery: 'ma' }).chips()).toEqual([]);
    const paths = { pathLinkPrefixes: ['/workspace/'], onOpenWorkspacePath: vi.fn() };
    expect(drawn('/workspace/notes.md for **@main**frame', paths).chips()).toEqual([]);
    expect(drawn('**/workspace/notes.md for @main**frame', paths).chips()).toEqual([]);
    expect(drawn('**/workspace/notes.md for @main** frame', paths).chips()).toEqual(['@main']);
    expect(drawn('**@main in /workspace/notes.md**frame', paths).chips()).toEqual(['@main']);
  });

  it('keeps a URL whole where a match of a search or a link to a file cuts the text', () => {
    expect(drawn('- one\n\n- obsidian://x/(@designer)', { searchQuery: '://x/' }).chips()).toEqual([]);
    expect(drawn('obsidian://x/**(**@designer) in /workspace/notes.md for (@main)', {
      pathLinkPrefixes: ['/workspace/'], onOpenWorkspacePath: vi.fn(),
    }).chips()).toEqual(['@main']);
  });

  it('tells a reference after a formatted word from the same one later in the text', () => {
    const { chips } = drawn('**bold**@designer and @designer in /workspace/notes.md', {
      pathLinkPrefixes: ['/workspace/'], onOpenWorkspacePath: vi.fn(),
    });
    expect(chips()).toEqual(['@designer']);
  });

  it('reads text that was parsed as words, not as Markdown once more', () => {
    expect(drawn('A literal \\` before @designer and $web-search').chips()).toEqual(['@designer', '$web-search']);
    expect(drawn('A path C:\\\\ (@designer) and \\~~~ @main').chips()).toEqual(['@designer', '@main']);
    expect(drawn('Costs \\$\\$ a lot, so $web-search').chips()).toEqual(['$web-search']);
    const wanted = known({ skills: new Map() });
    drawn('A literal \\` before $web-search', { references: wanted });
    expect(wanted.wantSkills).toHaveBeenCalled();
  });

  it('keeps prices, addresses, formulas and code plain beside a literal backtick', () => {
    const { chips } = drawn('A \\` then $5, $PATH, me@designer, obsidian://x/(@designer), $plain$ and `@designer`\n\n    @designer');
    expect(chips()).toEqual([]);
  });

  it('draws no chip where nobody says who is known, or where a text did not ask for them', () => {
    expect(drawn('Ask @designer', { references: null }).chips()).toEqual([]);
    const { container } = render(<References.Provider value={known()}><MarkdownRenderer content="Ask @designer" /></References.Provider>);
    expect(container.querySelector('.md-chip')).toBeNull();
  });

  it('draws one chip, not one in another, inside lists and emphasis', () => {
    const { chips, container } = drawn('- loose item with **@designer**\n\n- and $web-search');
    expect(chips()).toEqual(['@designer', '$web-search']);
    expect(container.querySelector('.md-chip .md-chip')).toBeNull();
  });

  it('keeps a link to a file that begins like an agent', () => {
    const { chips, getByRole } = drawn('See @main/notes.md and @main', {
      pathLinkPrefixes: ['/workspace/'], pathLinkAliases: { '@main/': '/workspace/main/' }, onOpenWorkspacePath: vi.fn(),
    });
    expect(getByRole('link')).toHaveTextContent('@main/notes.md');
    expect(chips()).toEqual(['@main']);
  });

  it('marks a match inside a chip, and one that runs over its edge in one piece', () => {
    const inside = drawn('Ask @designer now', { searchQuery: 'design' });
    expect(inside.container.querySelector('.md-chip mark')).toHaveTextContent('design');
    const across = drawn('Ask @designer now', { searchQuery: 'ask @designer' });
    expect(across.container.querySelector('mark')?.textContent).toBe('Ask @designer');
    expect(across.chips()).toEqual([]);
  });

  it('asks for the skills only once a text may name one', () => {
    const without = known();
    drawn('Ask @designer about $5', { references: without });
    expect(without.wantSkills).not.toHaveBeenCalled();
    const naming = known({ skills: new Map() });
    expect(drawn('Use $web-search', { references: naming }).chips()).toEqual([]);
    expect(naming.wantSkills).toHaveBeenCalled();
  });

  it('keeps the rest of a message on the page when news of agents and skills comes in', () => {
    const message = <MarkdownRenderer references content="First **words**, then $web-search" />;
    const { container, rerender } = render(<References.Provider value={known({ skills: new Map() })}>{message}</References.Provider>);
    const words = container.querySelector('strong');
    rerender(<References.Provider value={known()}>{message}</References.Provider>);
    expect(container.querySelector('.md-chip-skill')).toHaveTextContent('$web-search');
    expect(container.querySelector('strong')).toBe(words);
  });

  it('shows the picture the gateway holds, then the emoji, when it does not load', () => {
    const icons = { designer: { avatarUrl: '/api/agent-avatar?path=%2Favatar%2Fdesigner', emoji: '🎨' } };
    const { container } = render(
      <AgentIdentityProvider value={icons}>
        <References.Provider value={known()}><MarkdownRenderer references content="Ask @designer" /></References.Provider>
      </AgentIdentityProvider>,
    );
    const picture = container.querySelector('img.md-chip-face')!;
    expect(picture).toHaveAttribute('src', icons.designer.avatarUrl);
    act(() => { fireEvent.error(picture); });
    expect(container.querySelector('.md-chip-face')).toHaveAttribute('data-mark', '🎨');
  });
});
