import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UpdateNotice } from './UpdateNotice';

describe('UpdateNotice', () => {
  it('shows the update banner with a Reload action', async () => {
    const onReload = vi.fn();
    render(<UpdateNotice status="update-available" onReload={onReload} />);

    expect(screen.getByRole('status')).toHaveTextContent(/new version of Nerve is available/i);
    await userEvent.click(screen.getByRole('button', { name: /reload/i }));

    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('renders nothing while idle', () => {
    const { container } = render(<UpdateNotice status="idle" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing while the update is being applied', () => {
    const { container } = render(<UpdateNotice status="applying" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('goes away with Later, and reloads nothing', async () => {
    const onReload = vi.fn();
    render(<UpdateNotice status="update-available" onReload={onReload} />);
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onReload).not.toHaveBeenCalled();
  });
});
