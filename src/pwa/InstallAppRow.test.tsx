import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InstallAppRow } from './InstallAppRow';

describe('InstallAppRow', () => {
  it('renders an Install app button when the browser can prompt', async () => {
    const onInstall = vi.fn();
    render(<InstallAppRow state={{ mode: 'prompt' }} onInstall={onInstall} />);

    const button = screen.getByRole('button', { name: /install app/i });
    await userEvent.click(button);

    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it('shows Share → Add to Home Screen guidance on iOS', () => {
    render(<InstallAppRow state={{ mode: 'ios-guidance' }} />);

    expect(screen.getByText(/Add to Home Screen/)).toBeInTheDocument();
    expect(screen.getByText(/Open Share/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install app/i })).not.toBeInTheDocument();
  });

  it('is hidden when the app is already installed', () => {
    const { container } = render(<InstallAppRow state={{ mode: 'installed' }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is hidden when installation is unsupported', () => {
    const { container } = render(<InstallAppRow state={{ mode: 'unavailable' }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
