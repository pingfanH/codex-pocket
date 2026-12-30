import type { Page } from '@playwright/test';

export async function mockOpenEventSource(page: Page) {
  // A fulfilled Playwright route closes immediately. Keep the stream open for
  // tests with mocked history that are not exercising disconnects.
  await page.addInitScript(() => {
    class OpenEventSource extends EventTarget {
      static CLOSED = 2;
      readyState = 1;

      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('ready')));
      }

      close() { this.readyState = OpenEventSource.CLOSED; }
    }
    Object.defineProperty(window, 'EventSource', { value: OpenEventSource });
  });
}
