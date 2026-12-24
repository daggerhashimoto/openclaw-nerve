/** What must not break under the hands of whoever reads while the words come in. */
import { render, screen, waitFor } from '@testing-library/react';
import { beforeAll, expect, it } from 'vitest';
import { ArrivingAnswer } from './Answer';
import { TranscriptEnvProvider } from './env';

const arriving = (text: string) => <TranscriptEnvProvider value={{ agentName: 'Ada' }}><ArrivingAnswer text={text} /></TranscriptEnvProvider>;

beforeAll(async () => {
  // The lazy renderer, so that the first test does not wait for it
  await import('@/features/markdown/MarkdownRenderer');
});

it('keeps the focus on a link while the words go on, in the same paragraph and after it', async () => {
  const { rerender } = render(arriving('See [the docs](https://example.com) for'));
  const link = await screen.findByRole('link', { name: 'the docs' });
  link.focus();
  rerender(arriving('See [the docs](https://example.com) for more about it.'));
  expect(link).toHaveFocus();
  rerender(arriving('See [the docs](https://example.com) for more about it.\n\nAnd then'));
  await waitFor(() => expect(screen.getByText('And then')).toBeInTheDocument());
  expect(link).toHaveFocus();
});

it('keeps the very same text on the page when it is drawn again without new words, so that a selection stays', async () => {
  const { rerender } = render(arriving('Select these words.'));
  const words = (await screen.findByText('Select these words.')).firstChild;
  rerender(arriving('Select these words.'));
  expect(screen.getByText('Select these words.').firstChild).toBe(words);
});

it('never reads what a model writes as markup of the page', async () => {
  const { container } = render(arriving('Look: <img src=x onerror="alert(1)"> and <script>alert(2)</script> done'));
  await waitFor(() => expect(container).toHaveTextContent('done'));
  expect(container.querySelector('script, [onerror]')).toBeNull();
});
