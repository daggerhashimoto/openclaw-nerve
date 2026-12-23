import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Diamond, RuleNode } from './Diamond';
import { Lamp } from './Lamp';
import { MorphPane } from './MorphPane';
import { Step, StepLine, Steps } from './Steps';

describe('Lamp', () => {
  it('has a name only when no words beside it say the state', () => {
    const { container } = render(<><Lamp state="error" label="Failed" /><Lamp state="ran" /></>);
    expect(screen.getAllByRole('img')).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'Failed' })).toHaveAttribute('data-state', 'error');
    expect(container.querySelector('[data-state="ran"]')).toHaveAttribute('aria-hidden', 'true');
  });

  it('keeps one shape while an agent thinks, writes or uses a tool', () => {
    const { container } = render(<MorphPane state="live" activity="tool" toolSeq={3} tokens={10} label="Running exec" />);
    expect(screen.getByRole('img', { name: 'Running exec' })).toHaveAttribute('data-state', 'live');
    expect(container.querySelectorAll('.lamp')).toHaveLength(1);
  });
});

describe('Diamond', () => {
  it('pulses for the current step only, and not where it is kept still', () => {
    const { container } = render(<><Diamond state="now" /><Diamond state="now" still /><Diamond state="done" /><RuleNode /></>);
    expect(container.querySelectorAll('.diamond-pulse')).toHaveLength(1);
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('Steps', () => {
  it('says what a color says, and marks the current step', () => {
    render(
      <Steps label="What Forge did">
        <Step state="done" time="8s">Read the handler</Step>
        <Step state="needs" on="needs your OK">Deploy to staging</Step>
        <Step state="now" on="npm test" mono time="0:41">Test the limiter</Step>
        <Step state="failed">Read new mail</Step>
        <Step state="next">Update the docs</Step>
      </Steps>,
    );
    const steps = within(screen.getByRole('list', { name: 'What Forge did' })).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent)).toEqual([
      'Read the handler8s',
      'Needs you: Deploy to staging needs your OK',
      'Now: Test the limiter npm test0:41',
      'Failed: Read new mail',
      'Still to come: Update the docs',
    ]);
    expect(steps.filter((step) => step.getAttribute('aria-current') === 'step')).toEqual([steps[2]]);
  });

  it('reads as one picture when it lies', () => {
    render(<StepLine steps={['done', 'now', 'next']} label="Step 2 of 3, Test the limiter" />);
    const line = screen.getByRole('img', { name: 'Step 2 of 3, Test the limiter' });
    expect(line.children).toHaveLength(3);
  });
});
