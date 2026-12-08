import { StrictMode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ShowMoreButton } from './ShowMoreButton';

describe('ShowMoreButton', () => {
  it('recovers from an error and shows Retry under React StrictMode', async () => {
    const onShowMore = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(undefined);

    render(
      <StrictMode>
        <ShowMoreButton onShowMore={onShowMore} />
      </StrictMode>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load the rest of this message.');
    });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Show more' })).toBeEnabled();
    });
  });
});
