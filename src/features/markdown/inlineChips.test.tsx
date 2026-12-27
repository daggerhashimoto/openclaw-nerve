import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { renderInlineChips, type ChipAgent, type ChipSkill } from './inlineChips';

const agents = new Map<string, ChipAgent>([['designer', { id: 'designer', name: 'Designer' }]]);
const skills = new Map<string, ChipSkill>([['web-search', { name: 'web-search', emoji: '\ud83d\udd0e', description: 'Search the web' }]]);

function View({ text }: { text: string }) {
  return <p data-testid="view">{renderInlineChips(text, { agents, skills, renderPlainText: (plain) => plain })}</p>;
}

function words() {
  return screen.getByTestId('view').textContent ?? '';
}

describe('inline chips', () => {
  it('draws a chip with the agent picture for a known @id', () => {
    render(<View text="ask @designer to look" />);
    expect(screen.getByTestId('view').querySelector('.md-chip-agent')).toBeTruthy();
    const img = screen.getByTestId('view').querySelector('.md-chip-icon') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/agent-avatar/designer');
    expect(words()).toBe('ask @designer to look');
  });

  it('draws the skill emblem chip for a known $name', () => {
    render(<View text="search with $web-search now" />);
    const chip = screen.getByTestId('view').querySelector('.md-chip-skill');
    expect(chip).toBeTruthy();
    expect(chip?.querySelector('.md-chip-emoji')?.textContent).toBe('\ud83d\udd0e');
  });

  it('leaves unknown names, prices and URLs plain', () => {
    render(<View text="@ghost and $unknown and $5 and https://x.com/@designer" />);
    expect(screen.getByTestId('view').querySelector('.md-chip')).toBeNull();
    expect(words()).toBe('@ghost and $unknown and $5 and https://x.com/@designer');
  });

  it('keeps the words between chips in order, emblem and all', () => {
    render(<View text="@designer then $web-search then done" />);
    expect(words()).toBe('@designer then \ud83d\udd0e$web-search then done');
  });
});
