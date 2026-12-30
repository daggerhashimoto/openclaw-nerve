import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ImageLightbox } from './ImageLightbox';

const original = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
afterEach(() => {
  Object.assign(URL, original);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  let notify: (entries: { isIntersecting: boolean }[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof notify) { notify = callback; }
    observe() {}
    disconnect() {}
  });
  URL.createObjectURL = vi.fn(() => 'blob:shot');
  URL.revokeObjectURL = vi.fn();
  const fetcher = vi.fn<(src: string, init: RequestInit) => Promise<Response>>(async () => new Response('image'));
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, visible: (show = true) => act(() => notify([{ isIntersecting: show }])) };
}

const image = (name: string) => <ImageLightbox src={'/api/chat-attachment?view=image&name=' + name} alt={name} />;

it('loads on visibility, reuses the loaded image for zoom and revokes it on unmount', async () => {
  const { fetcher, visible } = setup();
  const view = render(image('a'));
  expect(fetcher).not.toHaveBeenCalled();
  visible();
  fireEvent.click(await screen.findByRole('button', { name: 'Open a' }));
  expect(screen.getByRole('dialog').querySelector('img')).toHaveAttribute('src', 'blob:shot');
  expect(fetcher).toHaveBeenCalledOnce();
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:shot');
});

it('ignores old responses after a room change and offers retry for a temporary error', async () => {
  const { fetcher, visible } = setup();
  let finish!: (response: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const view = render(image('a'));
  visible();
  view.rerender(image('b'));
  expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
  visible();
  finish(new Response('old'));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry image: b' }));
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  visible();
  expect(await screen.findByRole('img', { name: 'b' })).toHaveAttribute('src', 'blob:shot');
  view.unmount();
});

it('saves the loaded image under its original name without fetching a blob URL', async () => {
  const { fetcher, visible } = setup();
  const saved: string[][] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push([this.href, this.download]);
  });
  const view = render(image('shot.png'));
  visible();
  fireEvent.click(await screen.findByRole('button', { name: 'Open shot.png' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(fetcher).toHaveBeenCalledOnce();
  expect(saved).toEqual([['blob:shot', 'shot.png']]);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});
