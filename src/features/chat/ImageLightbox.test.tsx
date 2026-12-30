/** Tests for ImageLightbox, the chat image thumbnail. */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ImageLightbox } from './ImageLightbox';

describe('ImageLightbox', () => {
  it('shows the thumbnail while the image loads', () => {
    render(<ImageLightbox src="/api/chat-media?path=x" alt="sunset.png" />);
    expect(screen.getByRole('img', { name: 'sunset.png' })).toBeInTheDocument();
    expect(screen.queryByText('Image no longer available')).toBeNull();
  });

  it('says the image is no longer available when it cannot be loaded', () => {
    // A gateway-hosted image can expire (the gateway forgets it on restart), so the proxy answers 404.
    render(<ImageLightbox src="/api/chat-media?path=x" alt="sunset.png" />);
    fireEvent.error(screen.getByRole('img', { name: 'sunset.png' }));

    expect(screen.queryByRole('img', { name: 'sunset.png' })).toBeNull();
    const note = screen.getByText('Image no longer available');
    expect(note).toHaveAttribute('title', 'sunset.png');
    expect(note).toHaveClass('text-muted-foreground');
  });

  it.each([
    ['/api/chat-attachment?ref=media%3A%2F%2Finbound%2Fshot---aa.png&name=shot.png&view=image', 'shot.png'],
    ['/api/files?path=%2Fhome%2Fada%2Fplan.png', 'plan.png'],
  ])('saves %s under its own name', async (src, name) => {
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download); });
    const originalFetch = global.fetch;
    const { createObjectURL, revokeObjectURL } = URL;
    global.fetch = vi.fn(async () => ({ blob: async () => new Blob(['x']) }) as Response) as unknown as typeof fetch;
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    try {
      render(<ImageLightbox src={src} alt="picture" />);
      fireEvent.click(screen.getByRole('button', { name: 'Open picture' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(saved).toEqual([name]));
    } finally {
      click.mockRestore();
      global.fetch = originalFetch;
      Object.assign(URL, { createObjectURL, revokeObjectURL });
    }
  });

  it('tries again when the image source changes', () => {
    const { rerender } = render(<ImageLightbox src="/a.png" alt="first" />);
    fireEvent.error(screen.getByRole('img', { name: 'first' }));
    expect(screen.getByText('Image no longer available')).toBeInTheDocument();

    rerender(<ImageLightbox src="/b.png" alt="second" />);
    expect(screen.getByRole('img', { name: 'second' })).toBeInTheDocument();
    expect(screen.queryByText('Image no longer available')).toBeNull();
  });
});
