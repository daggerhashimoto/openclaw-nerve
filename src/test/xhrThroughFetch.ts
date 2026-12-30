import { vi } from 'vitest';

/**
 * Sends every XMLHttpRequest of a test through the `fetch` the test mocks, so one mock of the server answers
 * both. `requests` holds them in order: a test can report progress on one, or see that it was aborted.
 */
export function xhrThroughFetch() {
  const requests: FakeXhr[] = [];

  class FakeXhr {
    status = 0;
    responseText = '';
    aborted = false;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
    body: FormData | null = null;
    private method = '';
    private url = '';

    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }

    send(body: FormData) {
      this.body = body;
      requests.push(this);
      void this.answer(body);
    }

    abort() {
      this.aborted = true;
      this.onabort?.();
    }

    progress(loaded: number, total: number, lengthComputable = true) {
      this.upload.onprogress?.({ lengthComputable, loaded, total });
    }

    private async answer(body: FormData) {
      try {
        const response = await fetch(this.url, { method: this.method, body });
        const text = JSON.stringify(await response.json().catch(() => null));
        if (this.aborted) return;
        this.status = response.status ?? (response.ok ? 200 : 500);
        this.responseText = text;
        this.onload?.();
      } catch {
        if (!this.aborted) this.onerror?.();
      }
    }
  }

  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  return requests;
}
