import { expect, test, type Page, type Route } from '@playwright/test';

const scratchThread = {
  id: 'thread-1',
  name: 'Scratch conversation',
  preview: 'Synthetic UI regression transcript',
  cwd: '/scratch/ui-regressions',
  updatedAt: 1_700_000_000,
  recencyAt: 1_700_000_000,
  status: { type: 'idle', activeFlags: [] },
};

const otherScratchThread = {
  id: 'thread-2',
  name: 'Other conversation',
  preview: 'Synthetic safety fixture',
  cwd: '/scratch/ui-regressions',
  updatedAt: 1_700_000_001,
  recencyAt: 1_700_000_001,
  status: { type: 'idle', activeFlags: [] },
};

function entry(turn: number, item: Record<string, unknown>) {
  return { turnId: `ui-turn-${turn}`, item: { id: `ui-item-${turn}`, ...item } };
}

function longTranscript(count = 72) {
  return Array.from({ length: count }, (_, index) => entry(index, {
    type: index % 2 ? 'agentMessage' : 'userMessage',
    text: `${index % 2 ? 'Codex' : 'You'} message ${index}: ${'reader position content '.repeat(5)}`,
  }));
}

async function pair(page: Page) {
  await page.route('**/api/threads', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify([scratchThread, otherScratchThread]) }));
  await page.goto('/');
  const code = await (await page.request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await expect(page.getByRole('button', { name: /Scratch conversation/ })).toBeVisible();
}

async function routeHistory(page: Page, responder: (threadId: string, call: number) => unknown) {
  const calls = new Map<string, number>();
  await page.route('**/api/threads', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify([scratchThread, otherScratchThread]) }));
  await page.route('**/api/threads/*/history*', async (route: Route) => {
    const url = new URL(route.request().url());
    const threadId = url.pathname.split('/')[3];
    const call = (calls.get(threadId) ?? 0) + 1;
    calls.set(threadId, call);
    const body = responder(threadId, call);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
}

function history(thread: typeof scratchThread, data: unknown[], nextCursor: string | null = null) {
  return { thread, blocked: false, data, nextCursor };
}

test('settings reload refreshes the app without unpairing or losing text drafts', async ({ page }) => {
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, []));
  await pair(page);
  await page.getByRole('button', { name: /Other conversation/ }).click();
  const text = '  Keep my draft\nexactly 📝  ';
  await page.getByLabel('Message', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByLabel('Settings', { exact: true }).click();
  await Promise.all([
    page.waitForEvent('load'),
    page.getByRole('button', { name: 'Reload app', exact: true }).click(),
  ]);
  await expect(page.getByRole('button', { name: /Other conversation/ })).toBeVisible();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(text);
});

for (const width of [390, 1024]) test(`scrolling back loads earlier history once per page and keeps the reading position at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const entries = Array.from({ length: 100 }, (_, i) => entry(i, { type: 'agentMessage', text: `History message ${i}: preserved reading position` }));
  const requests: string[] = [], pending: Route[] = [];
  await page.route('**/api/threads/*/history*', async route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor) { requests.push(cursor); pending.push(route); }
    else await route.fulfill({ json: history(otherScratchThread, entries.slice(60), 'page-2') });
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(40);
  expect(requests).toEqual([]);
  const scroller = page.locator('#message-scroll');
  await scroller.evaluate(el => { el.scrollTop = 100; });
  await expect.poll(() => requests).toEqual(['page-2']);
  const anchor = page.locator('[data-key="ui-turn-60/ui-item-60"]');
  const before = await anchor.boundingBox();
  await expect(page.getByRole('button', { name: 'Loading earlier messages…' })).toBeDisabled();
  await scroller.evaluate(el => { el.dispatchEvent(new Event('scroll')); el.dispatchEvent(new Event('scroll')); });
  expect(requests).toEqual(['page-2']);
  await pending.shift()!.fulfill({ json: history(otherScratchThread, entries.slice(30, 61), 'page-3') });
  await expect(page.locator('#transcript .message')).toHaveCount(70);
  expect(Math.abs((await anchor.boundingBox())!.y - before!.y)).toBeLessThan(2);
  await scroller.evaluate(el => { el.scrollTop = 100; });
  await expect.poll(() => requests).toEqual(['page-2', 'page-3']);
  const secondAnchor = page.locator('[data-key="ui-turn-30/ui-item-30"]');
  const secondBefore = await secondAnchor.boundingBox();
  await pending.shift()!.fulfill({ json: history(otherScratchThread, entries.slice(0, 31)) });
  await expect(page.locator('#transcript .message')).toHaveCount(100);
  expect(Math.abs((await secondAnchor.boundingBox())!.y - secondBefore!.y)).toBeLessThan(2);
  await expect(page.locator('#older')).toBeHidden();
  await scroller.evaluate(el => { el.scrollTop = 0; });
  expect(requests).toEqual(['page-2', 'page-3']);
  expect(await page.locator('#transcript .message').evaluateAll(nodes => nodes.map(node => node.textContent!.match(/History message (\d+):/)![1]))).toEqual(entries.map((_, i) => String(i)));
});

test('earlier-history failures wait for explicit retry and late pages cannot enter another conversation', async ({ page }) => {
  const entries = longTranscript(50);
  let calls = 0, pending: Route | undefined;
  await page.route('**/api/threads/*/history*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('thread-1/')) return route.fulfill({ json: history(scratchThread, [entry(200, { type: 'agentMessage', text: 'Different conversation' })]) });
    if (!url.searchParams.has('cursor')) return route.fulfill({ json: history(otherScratchThread, entries, 'older') });
    if (++calls === 1) return route.fulfill({ status: 503, json: { message: 'Temporary history failure' } });
    pending = route;
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(50);
  await page.locator('#message-scroll').evaluate(el => { el.scrollTop = 0; });
  await expect(page.getByRole('button', { name: 'Retry earlier messages' })).toBeVisible();
  await page.locator('#message-scroll').evaluate(el => { for (let i = 0; i < 5; i++) el.dispatchEvent(new Event('scroll')); });
  expect(calls).toBe(1);
  await page.getByRole('button', { name: 'Retry earlier messages' }).click();
  await expect.poll(() => Boolean(pending)).toBe(true);
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await pending!.fulfill({ json: history(otherScratchThread, [entry(201, { type: 'agentMessage', text: 'Stale earlier page' })]) });
  await expect(page.locator('#transcript')).toContainText('Different conversation');
  await expect(page.locator('#transcript')).not.toContainText('Stale earlier page');
});

test('a non-advancing history page stops automatic requests and can be retried', async ({ page }) => {
  const entries = longTranscript(50);
  let olderCalls = 0;
  await page.route('**/api/threads/*/history*', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (!cursor) return route.fulfill({ json: history(otherScratchThread, entries, 'older') });
    olderCalls++;
    return route.fulfill({ json: olderCalls === 1 ? history(otherScratchThread, [], 'older') : history(otherScratchThread, [entry(100, { type: 'agentMessage', text: 'Recovered older history' })]) });
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(50);
  await page.locator('#message-scroll').evaluate(el => { el.scrollTop = 0; });
  await expect(page.getByRole('button', { name: 'Retry earlier messages' })).toBeVisible();
  await page.locator('#message-scroll').evaluate(el => el.dispatchEvent(new Event('scroll')));
  expect(olderCalls).toBe(1);
  await page.getByRole('button', { name: 'Retry earlier messages' }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(51);
  await expect(page.locator('#older')).toBeHidden();
  expect(olderCalls).toBe(2);
});

test('history prepends keep decoded images mounted and do not chain on their own scroll adjustment', async ({ page }) => {
  const imagePath = `/api/attachments/${'c'.repeat(64)}`;
  const data = [entry(300, { type: 'userMessage', content: [{ type: 'image', url: imagePath }] }), ...longTranscript(50)];
  let pending: Route | undefined, olderCalls = 0;
  await page.route(`**${imagePath}`, route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="160"/>' }));
  await page.route('**/api/threads/*/history*', route => {
    if (!new URL(route.request().url()).searchParams.has('cursor')) return route.fulfill({ json: history(otherScratchThread, data, 'page-2') });
    olderCalls++; pending = route;
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript .message-image')).toHaveCount(1);
  await page.locator('#message-scroll').evaluate(el => { el.scrollTop = 0; });
  await expect.poll(() => Boolean(pending)).toBe(true);
  await expect.poll(() => page.locator('.message-image').evaluate((img: HTMLImageElement) => img.naturalHeight)).toBe(160);
  await page.evaluate(() => { (window as any).__mountedHistoryImage = document.querySelector('.message-image'); });
  await pending!.fulfill({ json: history(otherScratchThread, [entry(301, { type: 'reasoning', text: 'Earlier activity' })], 'page-3') });
  await expect(page.locator('#transcript .message')).toHaveCount(52);
  expect(await page.evaluate(() => document.querySelector('.message-image') === (window as any).__mountedHistoryImage)).toBe(true);
  const before = await page.locator('.message-image').boundingBox();
  // Allow pending scroll/resize callbacks to run: the prepend itself must not
  // trigger another fetch or reflow a previously decoded image.
  await page.waitForTimeout(400);
  expect(olderCalls).toBe(1);
  expect(await page.locator('.message-image').boundingBox()).toEqual(before);
  // Another touch at the top must work even if Safari reports no scroll delta.
  await page.locator('#message-scroll').dispatchEvent('touchstart');
  await expect.poll(() => olderCalls).toBe(2);
  await pending!.fulfill({ json: history(otherScratchThread, [entry(302, { type: 'agentMessage', text: 'Next earlier page' })]) });
  await expect(page.locator('#transcript')).toContainText('Next earlier page');
});

for (const width of [390, 1024]) for (const metadata of [true, false]) test(`delayed images above the reader preserve the visible message at ${width}px (dimensions: ${metadata})`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const imagePath = `/api/attachments/${'d'.repeat(64)}`;
  let imageRoute: Route | undefined;
  await page.route(`**${imagePath}`, route => { imageRoute = route; });
  await page.route('**/api/threads/*/history*', route => {
    const older = new URL(route.request().url()).searchParams.has('cursor');
    return route.fulfill({ json: history(otherScratchThread, older ? [entry(200, { type: 'userMessage', content: [{ type: 'image', url: imagePath, ...(metadata ? { width: 300, height: 240 } : {}) }] })] : longTranscript(50), older ? null : 'older') });
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(50);
  await page.locator('#message-scroll').evaluate(el => { el.scrollTop = 0; });
  const anchor = page.locator('[data-key="ui-turn-0/ui-item-0"]');
  const before = await anchor.boundingBox();
  await expect.poll(() => Boolean(imageRoute)).toBe(true);
  await expect(page.locator('#transcript .message')).toHaveCount(51);
  await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - before!.y)).toBeLessThan(2);
  const reservedHeight = (await page.locator('.message-image').boundingBox())!.height;
  if (metadata) expect(reservedHeight).toBeGreaterThan(150);
  await imageRoute!.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="240"/>' });
  await expect.poll(() => page.locator('.message-image').evaluate((img: HTMLImageElement) => img.naturalHeight)).toBe(240);
  if (metadata) expect((await page.locator('.message-image').boundingBox())!.height).toBeCloseTo(reservedHeight, 0);
  await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - before!.y)).toBeLessThan(2);
  await page.waitForTimeout(250);
  expect(Math.abs((await anchor.boundingBox())!.y - before!.y)).toBeLessThan(2);
});

test('scrolling to the top during a live refresh queues history until the refresh finishes', async ({ page }) => {
  const data = longTranscript(50);
  let latestCalls = 0, olderCalls = 0, refresh: Route | undefined;
  await page.route('**/api/threads/*/history*', route => {
    if (new URL(route.request().url()).searchParams.has('cursor')) {
      olderCalls++;
      return route.fulfill({ json: history(scratchThread, [entry(200, { type: 'agentMessage', text: 'Queued earlier history' })]) });
    }
    if (++latestCalls === 1) return route.fulfill({ json: history(scratchThread, data, 'older') });
    refresh = route;
  });
  await pair(page); await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(50);
  await page.request.get('http://127.0.0.1:44319/change');
  await expect.poll(() => Boolean(refresh)).toBe(true);
  await page.locator('#message-scroll').dispatchEvent('touchstart');
  await page.locator('#message-scroll').evaluate(el => { el.scrollTop = 0; });
  // Let the scroll-idle trigger fire while the history transport is occupied.
  await page.waitForTimeout(250);
  expect(olderCalls).toBe(0);
  await refresh!.fulfill({ json: history(scratchThread, data, 'older') });
  await expect(page.locator('#transcript')).toContainText('Queued earlier history');
  expect(olderCalls).toBe(1);
});

test('slow earlier pages do not block new messages or overwrite the live turn', async ({ page }) => {
  const data = longTranscript(50);
  const live = { ...scratchThread, status: { type: 'active', activeFlags: [] }, latestTurn: { id: 'new-turn', status: 'inProgress' } };
  let latest = false, previous: Route | undefined;
  await page.route('**/api/threads/thread-1/history*', route => {
    if (new URL(route.request().url()).searchParams.has('cursor')) { previous = route; return; }
    return route.fulfill({ json: latest
      ? history(live, [...data, entry(51, { type: 'agentMessage', text: 'Live reply while older page waits' })], 'older')
      : history(scratchThread, data, 'older') });
  });
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#transcript .message')).toHaveCount(50);
  await page.locator('#message-scroll').dispatchEvent('touchstart');
  await page.locator('#message-scroll').evaluate(el => { el.scrollTop = 0; });
  await expect.poll(() => Boolean(previous)).toBe(true);
  latest = true;
  await page.request.get('http://127.0.0.1:44319/change');
  await expect(page.locator('#transcript')).toContainText('Live reply while older page waits');
  await expect(page.getByRole('button', { name: 'Stop response' })).toBeEnabled();
  await previous!.fulfill({ json: history(scratchThread, [entry(200, { type: 'agentMessage', text: 'Earlier page finally arrived' }), data[0]]) });
  await expect(page.locator('#transcript')).toContainText('Earlier page finally arrived');
  await expect(page.locator('#transcript .message')).toHaveCount(52);
  await expect(page.getByRole('button', { name: 'Stop response' })).toBeEnabled();
});

test('switching conversations discards a pending latest history read', async ({ page }) => {
  let previous: Route | undefined;
  await page.route('**/api/threads/*/history*', route => {
    if (route.request().url().includes('thread-1/')) { previous = route; return; }
    return route.fulfill({ json: history(otherScratchThread, [entry(1, { type: 'agentMessage', text: 'Current conversation reply' })]) });
  });
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect.poll(() => Boolean(previous)).toBe(true);
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('Current conversation reply');
  await previous!.fulfill({ json: history(scratchThread, [entry(2, { type: 'agentMessage', text: 'Stale conversation reply' })]) });
  await expect(page.locator('#title')).toHaveText('Other conversation');
  await expect(page.locator('#transcript')).not.toContainText('Stale conversation reply');
});

test('mobile composer stays in the viewport with a long transcript', async ({ page }) => {
  await routeHistory(page, (threadId) => history(
    threadId === 'thread-2' ? otherScratchThread : scratchThread,
    longTranscript(),
  ));
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('message 71');

  const reader = page.locator('#message-scroll'), jump = page.locator('#new-content');
  await expect(jump).toBeHidden();
  await reader.evaluate(node => { node.scrollTop -= 20; });
  await expect(jump).toBeVisible();
  await jump.click();
  await expect(jump).toBeHidden();
  await expect.poll(() => reader.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(2);
  await reader.evaluate(node => { node.scrollTop -= 20; });
  await expect(jump).toBeVisible();
  await reader.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(jump).toBeHidden();

  const compactHeader = await page.locator('.chat-header').boundingBox();
  expect(compactHeader!.height).toBeLessThanOrEqual(80);
  const backCircle = await page.locator('#back').boundingBox();
  expect(backCircle!.width).toBe(44);
  expect(backCircle!.height).toBe(44);
  await expect(page.locator('#back')).toHaveText('');
  await expect(page.locator('#title')).toBeVisible();
  await expect(page.locator('#title')).toHaveText('Scratch conversation');
  await expect(page.locator('#picker')).toBeHidden();
  const composer = await page.locator('.composer').boundingBox();
  expect(composer).not.toBeNull();
  expect(composer!.y + composer!.height).toBeLessThanOrEqual(844);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('live refresh does not move a reader who is away from the bottom', async ({ page }) => {
  let live = false;
  await routeHistory(page, (threadId) => {
    const thread = threadId === 'thread-2' ? otherScratchThread : scratchThread;
    const data = longTranscript(42);
    if (live) data.push(entry(100, { type: 'agentMessage', text: 'Live desktop update without reader jump' }));
    return history(thread, data);
  });
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('message 41');
  const reader = page.locator('#message-scroll');
  await expect(reader).toBeVisible();
  await reader.dispatchEvent('wheel', { deltaY: -200 });
  await reader.evaluate((element) => { element.scrollTop = Math.floor(element.scrollHeight / 3); });
  const before = await reader.evaluate((element) => element.scrollTop);
  live = true;

  await page.request.get('http://127.0.0.1:44319/change');
  await expect(page.getByText('Live desktop update without reader jump', { exact: true })).toBeVisible();
  const after = await reader.evaluate((element) => element.scrollTop);
  expect(Math.abs(after - before)).toBeLessThanOrEqual(8);
});

test('transcript renders hostile text and code as text, never executable markup', async ({ page }) => {
  await routeHistory(page, (threadId) => history(
    threadId === 'thread-2' ? otherScratchThread : scratchThread,
    [
      entry(1, {
        type: 'userMessage',
        text: '<img src=x onerror="window.__uiXss = true"> <script>window.__uiXss = true</script>',
      }),
      entry(2, {
        type: 'agentMessage',
        text: '```js\nconst literal = "<button>not a button</button>";\n```',
      }),
    ],
  ));
  await pair(page);
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('<img src=x onerror="window.__uiXss = true">');
  await expect(page.locator('#transcript')).toContainText('const literal = "<button>not a button</button>";');
  await expect(page.locator('#transcript img, #transcript script')).toHaveCount(0);
  expect(await page.evaluate(() => Boolean((window as Window & { __uiXss?: boolean }).__uiXss))).toBe(false);
});

test('desktop keeps the conversation sidebar visible while a chat is open', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await routeHistory(page, (threadId) => history(
    threadId === 'thread-2' ? otherScratchThread : scratchThread,
    longTranscript(8),
  ));
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#conversation')).toBeVisible();
  await expect(page.locator('#picker')).toBeVisible();
  await expect(page.getByRole('button', { name: /Other conversation/ })).toBeVisible();
  const sidebar = await page.locator('#picker').boundingBox();
  const chat = await page.locator('#conversation').boundingBox();
  expect(sidebar).not.toBeNull();
  expect(chat).not.toBeNull();
  expect(sidebar!.width).toBeGreaterThan(0);
  expect(chat!.x).toBeGreaterThanOrEqual(sidebar!.x + sidebar!.width - 1);
  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 800 });
    const pane = (await page.locator('#conversation').boundingBox())!;
    const transcript = (await page.locator('#transcript').boundingBox())!;
    const composer = (await page.locator('#conversation .input-bar').boundingBox())!;
    expect(Math.abs(transcript.x + transcript.width / 2 - pane.x - pane.width / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(composer.x + composer.width / 2 - pane.x - pane.width / 2)).toBeLessThanOrEqual(2);
    await expect(page.locator('#title')).toHaveText('Scratch conversation');
  }
  await page.screenshot({ path: '.local/desktop-conversation.png' });
});

test('paired shell contains no marketing or instructional banner', async ({ page }) => {
  await routeHistory(page, (threadId) => history(
    threadId === 'thread-2' ? otherScratchThread : scratchThread,
    [entry(1, { type: 'agentMessage', text: 'Ready for the conversation.' })],
  ));
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('[data-testid="marketing-banner"], .marketing-banner, .instruction-banner')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(/download|install the app|get started|how it works/i);
});


test('keyboard resize and visual viewport pan keep composer and header in the visible area', async ({ page }) => {
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    (window as any).__keyboardViewport = viewport;
  });
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, longTranscript(40)));
  await pair(page);
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('message 39');
  // Simulate the iPhone home-indicator inset, which desktop Chromium reports as zero.
  await page.evaluate(() => document.documentElement.style.setProperty('--composer-safe-area', '34px'));
  await expect.poll(() => page.locator('.composer').evaluate(el => getComputedStyle(el).paddingBottom)).toBe('44px');
  const text = 'First line\nSecond line';
  await page.getByLabel('Message', { exact: true }).fill(text);
  // iOS may auto-scroll before its visualViewport resize/pan events arrive.
  await page.locator('#message-scroll').evaluate(node => { node.scrollTop -= 140; node.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => {
    const v = (window as any).__keyboardViewport;
    v.height = 340; v.offsetTop = 160; v.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => {
    const app = await page.locator('#app').boundingBox();
    const composer = await page.locator('.composer').boundingBox();
    const header = await page.locator('.chat-header').boundingBox();
    return !!app && !!composer && !!header && Math.abs(app.y - 160) < 2 && Math.abs(app.height - 340) < 2 && composer.y >= 160 && composer.y + composer.height <= 501 && header.y >= 160;
  }).toBe(true);
  const reader = page.locator('#message-scroll');
  await expect.poll(() => reader.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(2);
  await expect(page.locator('#new-content')).toBeHidden();
  const latestMessage = await page.locator('#transcript article').last().boundingBox();
  const composerTop = (await page.locator('.composer').boundingBox())!.y;
  expect(latestMessage!.y + latestMessage!.height).toBeLessThanOrEqual(composerTop);
  await expect(page.locator('html')).toHaveAttribute('data-keyboard', 'open');
  await expect.poll(() => page.locator('.composer').evaluate(el => getComputedStyle(el).paddingBottom)).toBe('6px');
  // Panning can arrive as a scroll event without a second resize event.
  await page.evaluate(() => { const v = (window as any).__keyboardViewport; v.offsetTop = 200; v.dispatchEvent(new Event('scroll')); });
  await expect.poll(async () => Math.round((await page.locator('#app').boundingBox())!.y)).toBe(200);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(text);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  // Deliberate reading while typing still takes priority over keyboard following.
  await reader.dispatchEvent('wheel', { deltaY: -200 });
  await reader.evaluate(node => { node.scrollTop -= 200; });
  await expect(page.locator('#new-content')).toBeVisible();
  const readingTop = await reader.evaluate(node => node.scrollTop);
  await page.evaluate(() => { const v = (window as any).__keyboardViewport; v.height = 320; v.offsetTop = 220; v.dispatchEvent(new Event('resize')); });
  await expect.poll(() => page.locator('#app').evaluate(el => el.getBoundingClientRect().height)).toBe(320);
  expect(await reader.evaluate(node => node.scrollTop)).toBeCloseTo(readingTop, 0);
  await page.getByLabel('Message', { exact: true }).blur();
  await page.evaluate(() => { const v = (window as any).__keyboardViewport; v.height = 844; v.offsetTop = 0; v.dispatchEvent(new Event('resize')); });
  await expect.poll(async () => Math.round((await page.locator('#app').boundingBox())!.height)).toBe(844);
  await expect.poll(async () => Math.round((await page.locator('#app').boundingBox())!.y)).toBe(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator('html')).toHaveAttribute('data-keyboard', 'closed');
  await expect.poll(() => page.locator('.composer').evaluate(el => getComputedStyle(el).paddingBottom)).toBe('44px');
  // A pinch zoom should magnify normally rather than shrink/reposition the app.
  await page.evaluate(() => { const v = (window as any).__keyboardViewport; v.scale = 2; v.height = 422; v.offsetTop = 90; v.dispatchEvent(new Event('resize')); });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await page.locator('#app').evaluate(el => Math.round(el.getBoundingClientRect().height))).toBe(844);
});

test('Markdown formats replies without executing HTML or loading embedded images', async ({ page }) => {
  const text = '**Bold** and *italic* with `inline <code>`.\n\n- First\n- Second\n\n3. Third\n4. Fourth\n\n> Quoted text\n\n[Docs](https://example.com/docs) [unsafe](javascript:alert(1))\n\n![remote picture](https://unsafe.example.invalid/image.png)\n\n<img src=x onerror="window.__markdownXss=true">\n\n| Name | Value |\n| --- | --- |\n| one | two |\n\n```html\n<script>literal code</script>\n```';
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, [entry(1, { type: 'agentMessage', text })]));
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  const bubble = page.locator('#transcript .bubble');
  await expect(bubble.locator('strong')).toHaveText('Bold');
  await expect(bubble.locator('em')).toHaveText('italic');
  await expect(bubble.locator('p>code').first()).toHaveText('inline <code>');
  await expect(bubble.locator('ul>li')).toHaveCount(2);
  await expect(bubble.locator('ol')).toHaveAttribute('start', '3');
  await expect(bubble.locator('blockquote')).toContainText('Quoted text');
  await expect(bubble.locator('table')).toContainText('one');
  await expect(bubble.getByRole('link', { name: 'Docs' })).toHaveAttribute('href', 'https://example.com/docs');
  await expect(bubble.getByRole('link', { name: 'Docs' })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(bubble.locator('a')).toHaveCount(1);
  await expect(bubble.locator('img,script,iframe')).toHaveCount(0);
  await expect(bubble.locator('.code-block code')).toHaveText('<script>literal code</script>\n');
  await expect(bubble).toContainText('<img src=x onerror="window.__markdownXss=true">');
  expect(await page.evaluate(() => performance.getEntriesByType('resource').some(resource => resource.name.includes('unsafe.example.invalid')))).toBe(false);
  expect(await page.evaluate(() => Boolean((window as any).__markdownXss))).toBe(false);
  await page.screenshot({ path: '.local/markdown-browser.png', fullPage: true });
});

test('code buttons copy only their block with exact whitespace and stable feedback', async ({ page }) => {
  const code = '  printf "<hello>"  \n\tsecond line\n\n';
  const text = `Outside text and \`inline code\`.\n\n\`\`\`sh\n${code}\`\`\`\n\n~~~\nother command\n~~~`;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text: string) => {
        if ((window as any).__failCopy) throw new Error('denied');
        (window as any).__copiedCode = text;
      },
    } });
  });
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, [entry(1, { type: 'agentMessage', text })]));
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const buttons = page.locator('.code-copy');
    await expect(buttons).toHaveCount(2);
    const before = await buttons.first().boundingBox();
    await expect(buttons.first().locator('svg')).toBeVisible();
    await buttons.first().click();
    await expect(buttons.first()).toHaveAttribute('aria-label', 'Copied');
    expect(await page.evaluate(() => (window as any).__copiedCode)).toBe(code);
    expect(await buttons.first().boundingBox()).toEqual(before);
    await expect(buttons.first()).toHaveAttribute('aria-label', 'Copy code');
    await buttons.last().click();
    expect(await page.evaluate(() => (window as any).__copiedCode)).toBe('other command\n');
    await expect(page.getByRole('button', { name: 'Copy message', exact: true })).toHaveCount(1);
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: '.local/code-copy-dark.png' });
  await page.evaluate(() => { (window as any).__failCopy = true; });
  await page.locator('.code-copy').first().click();
  await expect(page.locator('.code-copy').first()).toHaveAttribute('aria-label', 'Copy failed');
  await expect(page.locator('.code-copy').first()).toHaveAttribute('aria-label', 'Copy code');
});

test('code surfaces show safe language labels and syntax colors with independent horizontal scrolling', async ({ page }) => {
  const code = '"scripts": {\n  "dev": "next dev",\n  "build": "next build",\n  "start": "next start"\n}\n';
  const text = `Next scripts:\n\n\`\`\`json\n${code}\`\`\`\n\n\`\`\`unknown\n${'long command '.repeat(30)}\n\`\`\`\n\n\`\`\`html\n<img src=x onerror="window.codeXss=true">\n\`\`\``;
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, [entry(1, { type: 'agentMessage', text })]));
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('.code-language')).toHaveText(['json', 'unknown', 'html']);
  expect(await page.locator('.code-block code').first().textContent()).toBe(code);
  await expect(page.locator('.code-block .hljs-attr').first()).toHaveText('"scripts"');
  await expect(page.locator('.code-block .hljs-string').first()).toHaveText('"next dev"');
  await expect(page.locator('.code-block img')).toHaveCount(0);
  expect(await page.evaluate(() => Boolean((window as any).codeXss))).toBe(false);
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const pre = page.locator('.code-block').nth(1), copy = page.locator('.code-copy').nth(1);
    const before = await copy.boundingBox();
    expect(await pre.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await pre.evaluate(el => { el.scrollLeft = 120; });
    expect(await copy.boundingBox()).toEqual(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.locator('.code-container').first().screenshot({ path: `.local/code-surface-${width}-${colorScheme}.png` });
    }
  }
});

test('reopening follows the bottom after delayed images and layout changes, while readers can scroll up', async ({ page }) => {
  const imageId = 'a'.repeat(64), imagePath = `/api/attachments/${imageId}`;
  let delayed: Route | undefined;
  const data = [...longTranscript(45), entry(90, { type: 'userMessage', content: [{ type: 'text', text: 'Late screenshot' }, { type: 'image', url: imagePath }] }), entry(91, { type: 'agentMessage', text: 'Latest reply' })];
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, data, 'older'));
  await page.route(`**${imagePath}`, route => { delayed = route; });
  await pair(page);
  await page.getByRole('button', { name: 'Search workspace', exact: true }).click();
  await page.locator('#filter').focus();
  expect(await page.locator('#filter').evaluate(input => getComputedStyle(input).outlineStyle)).toBe('none');
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('Latest reply');
  await expect.poll(() => !!delayed).toBe(true);
  const reader = page.locator('#message-scroll');
  const gap = () => reader.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await delayed!.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="320"><rect width="300" height="320" fill="green"/></svg>' });
  await expect.poll(() => page.locator('.message-image').evaluate((img: HTMLImageElement) => img.naturalHeight)).toBe(320);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await reader.dispatchEvent('wheel', { deltaY: -200 });
  await reader.evaluate(node => { node.scrollTop = 0; });
  await expect.poll(gap).toBeGreaterThan(100);
  await page.unroute(`**${imagePath}`);
  await page.route(`**${imagePath}`, route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="320"/>' }));
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('Latest reply');
  await expect.poll(gap).toBeLessThanOrEqual(2);
});

test('outside touch dismisses Settings without opening or focusing the control underneath', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, longTranscript(10)));
    await page.route('**/api/notifications', route => route.fulfill({ json: { enabled: false } }));
    await pair(page);
    await page.getByRole('button', { name: 'Conversations', exact: true }).tap();
    await page.getByRole('button', { name: 'Search chats', exact: true }).tap();
    await page.locator('#filter').blur();
    const settings = page.getByLabel('Settings', { exact: true }), menu = page.locator('#settings');
    await settings.tap(); await expect(menu).toHaveAttribute('open', '');
    await page.locator('#settings-title').tap(); await expect(menu).toHaveAttribute('open', '');
    const conversation = page.getByRole('button', { name: /Scratch conversation/ });
    const originalBackground = await conversation.evaluate(row => getComputedStyle(row).backgroundColor);
    const rowBox = await conversation.boundingBox();
    await page.mouse.click(rowBox!.x + 12, rowBox!.y + 12); await expect(menu).not.toHaveAttribute('open');
    await expect(page.locator('#conversation')).toBeHidden();
    await expect(page.locator('#picker')).toBeVisible();
    // Mobile browsers may retain an emulated :hover state after a touch.
    await conversation.hover();
    await expect.poll(() => conversation.evaluate(row => getComputedStyle(row).backgroundColor)).toBe(originalBackground);
    await expect(conversation).not.toBeFocused();
    await expect(conversation).toHaveAttribute('aria-current', 'false');
    await settings.tap(); await expect(menu).toHaveAttribute('open', '');
    await page.mouse.click(rowBox!.x + 12, rowBox!.y + 12);
    await expect(menu).not.toHaveAttribute('open');
    await expect(conversation).not.toBeFocused();
    await conversation.tap(); await expect(page.locator('#conversation')).toBeVisible();
  } finally { await context.close(); }
});

test('browser Back restores the list and the mobile drawer preserves the open chat and draft', async ({ page }) => {
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, longTranscript(25)));
  await pair(page);
  const originalLength = await page.evaluate(() => history.length);
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('message 24');
  await page.locator('#draft').fill('  preserve my swipe-back draft\n🙂  ');
  expect(await page.evaluate(() => history.length)).toBe(originalLength + 1);
  await page.goBack();
  await expect(page.locator('#picker')).toBeVisible();
  await expect(page.locator('#conversation')).toBeHidden();
  await page.goForward();
  await expect(page.locator('#conversation')).toBeVisible();
  await expect(page.locator('#draft')).toHaveValue('  preserve my swipe-back draft\n🙂  ');
  const showConversations = page.getByRole('button', { name: 'Conversations', exact: true });
  await showConversations.click();
  await expect(page.locator('#picker')).toBeVisible();
  await expect(page.locator('#back')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#conversation')).toHaveAttribute('inert', '');
  await page.keyboard.press('Escape');
  await expect(page.locator('#picker')).toBeHidden();
  await expect(page.locator('#conversation')).not.toHaveAttribute('inert', '');
  await expect(page.locator('#draft')).toHaveValue('  preserve my swipe-back draft\n🙂  ');
  await showConversations.click();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#picker')).toBeHidden();
  expect(await page.evaluate(() => history.length)).toBe(originalLength + 1);
  expect(writes).toEqual([]);
});

test('working dots are accessible, respect reduced motion, and yield to CLI-action and idle states', async ({ page }) => {
  let working = true, blocked = false;
  await routeHistory(page, id => history({ ...(id === 'thread-2' ? otherScratchThread : scratchThread), status: { type: working ? 'active' : 'idle', activeFlags: [] } }, longTranscript(10)));
  // Keep the blocking flag in the same authoritative history response.
  await page.route('**/api/threads/*/history*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...history({ ...scratchThread, status: { type: working ? 'active' : 'idle', activeFlags: [] } }, longTranscript(10)), blocked }) }));
  await pair(page); await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#activity .working-dots>span')).toHaveCount(3);
  await expect(page.locator('#activity')).toContainText('Working');
  await expect(page.locator('#activity .working-dots')).toHaveAttribute('aria-hidden', 'true');
  expect(await page.locator('.working-dots>span').first().evaluate(dot => getComputedStyle(dot).animationName)).toBe('pocket-dot');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  expect(await page.locator('.working-dots>span').first().evaluate(dot => getComputedStyle(dot).animationName)).toBe('none');
  await page.screenshot({ path: '.local/working-dots-dark.png' });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.screenshot({ path: '.local/floating-header-light.png' });
  blocked = true;
  await page.request.get('http://127.0.0.1:44319/change');
  await expect(page.locator('#activity')).toHaveText('Needs action in Codex CLI');
  await expect(page.locator('.working-dots')).toHaveCount(0);
  blocked = false; working = false;
  await page.request.get('http://127.0.0.1:44319/change');
  await expect(page.locator('#activity')).toBeHidden();
});

test('green marks newly completed unseen work, survives reload, and clears only after viewing latest', async ({ page }) => {
  let latest = { id: 'finished-before-pocket', status: 'completed' };
  const thread = () => ({ ...otherScratchThread, latestTurn: latest, status: { type: latest.status === 'inProgress' ? 'active' : 'idle', activeFlags: [] } });
  await page.route('**/api/threads', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify([thread()]) }));
  await page.route('**/api/threads/thread-2/history*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(history(thread(), [{ turnId: latest.id, item: { id: 'latest-reply', type: 'agentMessage', text: 'Latest finished work' } }])) }));
  await page.goto('/');
  const code = await (await page.request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code); await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  const row = page.locator('[data-thread-id="thread-2"]');
  await expect(row).toBeVisible();
  await expect(row.locator('.thread-state')).toHaveCount(0); // Old untouched history is the baseline.
  latest = { id: 'new-work', status: 'inProgress' };
  await page.getByRole('button', { name: 'Search workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Loaded', exact: true }).click();
  await expect(row.locator('.thread-state')).toHaveAttribute('aria-label', 'Working');
  latest = { id: 'new-work', status: 'completed' };
  // The visible list also polls activity without requiring a scope tap or visiting the chat.
  await expect(row.locator('.thread-state.unread')).toBeVisible({ timeout: 8000 });
  await expect(row.locator('.thread-state.unread')).toHaveAttribute('aria-label', 'Finished — not viewed');
  await page.reload();
  await expect(row.locator('.thread-state.unread')).toBeVisible();
  await row.click(); await expect(page.locator('#transcript')).toContainText('Latest finished work');
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await expect(row.locator('.thread-state')).toHaveCount(0);
  await page.reload(); await expect(row).toBeVisible();
  await expect(row.locator('.thread-state')).toHaveCount(0);
  const receipts = await page.evaluate(() => localStorage.getItem('pocket-read-v1'));
  expect(receipts).not.toContain('Latest finished work');
});

test('async question enables an exact reply during work, survives reload, and clears after acceptance', async ({ page }) => {
  const question = { itemId: 'async-q', turnId: 'active-turn' };
  let answered = false;
  const thread = () => ({ ...otherScratchThread, status: { type: 'active', activeFlags: [] }, latestTurn: { id: 'active-turn', status: 'inProgress' } });
  await page.route('**/api/threads/*/history*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...history(thread(), [{ turnId: 'active-turn', item: { id: 'async-q', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Which color?', options: ['Blue', 'Green'] }], text: '' } }]), question: answered ? null : question }) }));
  // Pocket's original accepted turn must not prevent a question reply in that turn.
  await page.route('**/api/submissions', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: 'original-send', threadId: 'thread-2', turnId: 'active-turn', state: 'accepted' }]) }));
  await page.route('**/api/submissions/*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: 'original-send', threadId: 'thread-2', turnId: 'active-turn', state: 'accepted' }) }));
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('Which color?');
  await page.reload(); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#draft')).toHaveAttribute('placeholder', 'Reply to question');
  const exact = '  Green\nplease  ';
  await page.getByLabel('Message', { exact: true }).fill(exact);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  let payload: any;
  await page.route('**/api/threads/thread-2/messages', async route => {
    payload = route.request().postDataJSON(); answered = true;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: payload.clientSubmissionId, threadId: 'thread-2', turnId: 'active-turn', state: 'accepted' }) });
  });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  expect(payload.text).toBe(exact); expect(payload.question).toEqual(question);
  await expect(page.locator('#draft')).toHaveAttribute('placeholder', 'Follow-up');
  await page.getByLabel('Message', { exact: true }).fill('Do something else');
  await expect(page.locator('#draft')).toHaveAttribute('placeholder', 'Follow-up');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
});

test('working follow-up captures the active turn and preserves draft when that turn ends before send', async ({ page }) => {
  const activeThread = { ...otherScratchThread, status: { type: 'active', activeFlags: [] }, latestTurn: { id: 'active-follow', status: 'inProgress' } };
  await routeHistory(page, () => history(activeThread, longTranscript(12)));
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#draft')).toHaveAttribute('placeholder', 'Follow-up');
  const text = '  Also test this\non the phone  ';
  await page.getByLabel('Message', { exact: true }).fill(text);
  let payload: any;
  await page.route('**/api/threads/thread-2/messages', async route => {
    payload = route.request().postDataJSON();
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'conflict', message: 'The active turn changed or finished. Refresh and send again.' }) });
  });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  expect(payload.text).toBe(text); expect(payload.expectedTurnId).toBe('active-follow'); expect(payload.question).toBeUndefined();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(text);
  await expect(page.locator('#submission-status')).toContainText('active turn changed');
});


test.describe('touch rotation', () => {
  test.use({ hasTouch: true });
  test('portrait landscape portrait preserves type sizing and composer tap focus', async ({ page }) => {
    await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, longTranscript(40)));
    await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
    await expect(page.locator('#transcript')).toContainText('message 39');
    const draft = page.getByLabel('Message', { exact: true });
    for (const width of [390, 844, 390, 844, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 390 });
      await expect.poll(() => draft.evaluate(el => getComputedStyle(el).fontSize)).toBe('16px');
      await expect.poll(() => page.locator('#filter').evaluate(el => getComputedStyle(el).fontSize)).toBe('16px');
      const box = (await draft.boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.id, point)).toBe('draft');
      await page.touchscreen.tap(point.x, point.y);
      await expect(draft).toBeFocused();
      await page.keyboard.type('x');
      await draft.blur();
      expect(await page.locator('#transcript .bubble').last().evaluate(el => getComputedStyle(el).fontSize)).toBe('16px');
    }
    await expect(draft).toHaveValue('xxxxx');
    const viewportMeta = await page.locator('meta[name="viewport"]').getAttribute('content');
    expect(viewportMeta).not.toMatch(/maximum-scale|user-scalable=no/);
  });
});

test('recovers actual document scroll after rotation without resetting transcript position or keyboard pan', async ({ page }) => {
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height: 812, width: 402, scale: 1 });
    Object.defineProperty(viewport, 'offsetTop', { get: () => (window as any).__keyboardPan ?? window.scrollY });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    (window as any).__rotationViewport = viewport;
  });
  await page.setViewportSize({ width: 402, height: 812 });
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, longTranscript(40)));
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('message 39');
  const reader = page.locator('#message-scroll');
  await reader.dispatchEvent('wheel', { deltaY: -200 });
  await reader.evaluate(el => { el.scrollTop -= 200; });
  await expect(page.locator('#new-content')).toBeVisible();
  const readingTop = await reader.evaluate(el => el.scrollTop);
  // Permit the root scroll that iOS creates despite a fixed body. It is separate
  // from the transcript scroll and must be reset, not compensated with CSS top.
  await page.evaluate(() => { const root = document.documentElement; root.style.setProperty('overflow-y', 'scroll', 'important'); const spacer = document.createElement('div'); spacer.style.height = '1000px'; spacer.style.pointerEvents = 'none'; root.append(spacer); });
  await page.evaluate(() => window.scrollTo(0, 62));
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await expect.poll(() => page.locator('#app').evaluate(el => el.style.getPropertyValue('--app-top') || getComputedStyle(el).top)).toBe('0px');
  expect(await reader.evaluate(el => el.scrollTop)).toBe(readingTop);
  const draft = page.getByLabel('Message', { exact: true });
  await draft.click(); await expect(draft).toBeFocused();
  await page.evaluate(() => { (window as any).__keyboardPan = 396; const v = (window as any).__rotationViewport; v.height = 416; v.dispatchEvent(new Event('resize')); });
  await expect(page.locator('html')).toHaveAttribute('data-keyboard', 'open');
  await expect.poll(() => page.locator('#app').evaluate(el => getComputedStyle(el).top)).toBe('396px');
  await page.evaluate(() => window.scrollTo(0, 62));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await page.evaluate(() => scrollY)).toBe(62);
});

test('document-scroll recovery does not loop if the browser refuses the reset', async ({ page }) => {
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 62, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => 62 });
    (window as any).__scrollResets = 0;
    window.scrollTo = () => { (window as any).__scrollResets++; };
  });
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => (window as any).__scrollResets)).toBe(1);
  await page.evaluate(() => new Promise(resolve => { let frames = 20; const tick = () => { if (--frames) requestAnimationFrame(tick); else resolve(null); }; requestAnimationFrame(tick); }));
  expect(await page.evaluate(() => (window as any).__scrollResets)).toBe(1);
});

test('consecutive activity stays grouped and expanded details survive live refresh', async ({ page }) => {
  const data = [
    entry(1, { type: 'userMessage', text: 'Please inspect this scratch project' }),
    entry(2, { type: 'reasoning', text: 'Synthetic reasoning detail' }),
    { turnId: 'ui-turn-2', item: { id: 'tool-a', type: 'commandExecution', status: 'completed', command: 'synthetic command detail' } },
    entry(3, { type: 'agentMessage', text: 'Inspection complete' }),
    entry(4, { type: 'commandExecution', status: 'inProgress', command: 'separate activity detail' }),
  ];
  let loads = 0;
  await routeHistory(page, () => { loads++; return history(scratchThread, data); });
  await pair(page); await page.getByRole('button', { name: /Scratch conversation/ }).click();
  const groups = page.locator('#transcript article.activity');
  await expect(groups).toHaveCount(2);
  const first = groups.first();
  await expect(first.locator(':scope > details > summary')).toHaveText('Activity · 2');
  await first.locator(':scope > details > summary').click();
  await first.getByText('Terminal · Done', { exact: true }).click();
  await expect(first.locator('pre').last()).toBeVisible();
  const previousLoads = loads;
  await page.request.get('http://127.0.0.1:44319/change');
  await expect.poll(() => loads).toBeGreaterThan(previousLoads);
  await expect(first.locator(':scope > details')).toHaveAttribute('open', '');
  await expect(first.locator('pre').last()).toBeVisible();
  await expect(page.locator('.userMessage .copy-button')).toHaveCount(0);
  await expect(page.locator('.agentMessage .copy-button')).toHaveCount(1);
});

test('text drafts survive refresh per conversation and clear only after a confirmed send', async ({ page }) => {
  await routeHistory(page, id => history(id === 'thread-2' ? otherScratchThread : scratchThread, longTranscript(4)));
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  let sends = 0;
  await page.route('**/api/threads/*/messages', route => {
    sends++;
    const body = route.request().postDataJSON();
    return route.fulfill({ json: { id: body.clientSubmissionId, threadId: 'thread-2', turnId: 'confirmed-turn', state: 'completed' } });
  });
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  const exact = '  Unsent draft\nwith whitespace 📝  ';
  await page.getByLabel('Message', { exact: true }).fill(exact);
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await page.getByLabel('Message', { exact: true }).fill('Other draft');
  await page.reload();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Other draft');
  expect(sends).toBe(0);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  await page.reload();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(exact);
  expect(sends).toBe(1);
});

test('accepted messages stay visible across reload until history contains the matching client ID', async ({ page }) => {
  const text = 'Message visible while waiting for history';
  let submissionId = '', delivered = false, sends = 0;
  await routeHistory(page, () => history(otherScratchThread, delivered ? [{
    turnId: 'matched-turn', item: { id: 'remote-message', type: 'userMessage', text, clientId: submissionId },
  }] : []));
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  await page.route('**/api/threads/thread-2/messages', route => {
    sends++;
    submissionId = route.request().postDataJSON().clientSubmissionId;
    return route.fulfill({ json: { id: submissionId, threadId: 'thread-2', turnId: 'matched-turn', state: 'completed' } });
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await page.locator('#draft').fill(text); await page.locator('#send').click();
  await expect(page.locator('#draft')).toHaveValue('');
  await expect(page.locator('.local-message')).toContainText(text);
  await expect(page.locator('.local-delivery')).toContainText('waiting for history');
  await page.reload(); await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('.local-message')).toContainText(text);
  delivered = true;
  await page.request.get('http://127.0.0.1:44319/change-other');
  await expect(page.locator('#transcript .userMessage')).toHaveCount(1);
  await expect(page.locator('.local-message')).toHaveCount(0);
  await expect(page.locator('#transcript')).toContainText(text);
  expect(sends).toBe(1);
});

test('a rejected send restores exact text and keeps a local message after re-pairing', async ({ page }) => {
  await routeHistory(page, () => history(otherScratchThread, []));
  const text = '  Refill <img> exactly\nsecond line  ';
  let reject!: () => void;
  const waitForRejection = new Promise<void>(resolve => { reject = resolve; });
  await page.route('**/api/threads/thread-2/messages', async route => {
    expect(route.request().postDataJSON().text).toBe(text);
    await waitForRejection;
    await route.fulfill({ status: 409, json: { message: 'The active turn changed.' } });
  });
  await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
  await page.locator('#draft').fill(text); await page.locator('#send').click();
  await expect(page.locator('.local-delivery')).toHaveText('Sending…');
  await page.locator('#draft').fill('');
  reject();
  await expect(page.locator('#draft')).toHaveValue(text);
  await expect(page.locator('.local-delivery')).toHaveText('Not sent');
  await expect(page.locator('.local-message .bubble')).toHaveJSProperty('textContent', text);
  await expect(page.locator('.local-message img')).toHaveCount(0);
  await page.context().clearCookies();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Pair this device', exact: true })).toBeVisible();
  await expect(page.locator('#transcript')).toBeEmpty();
  const code = await (await page.request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.locator('#draft')).toHaveValue(text);
  await expect(page.locator('.local-delivery')).toHaveText('Not sent');
});

for (const edited of [false, true]) {
  test(`confirmation restored after refresh ${edited ? 'preserves newer edits' : 'clears the captured draft'} without resending`, async ({ page }) => {
    let pending: any, sends = 0;
    await routeHistory(page, () => history(otherScratchThread, pending?.turnId
      ? [...longTranscript(4), { turnId: pending.turnId, item: { id: 'confirmed-item', clientId: pending.id, type: 'userMessage', text: 'Captured text' } }]
      : longTranscript(4)));
    await page.route('**/api/submissions', route => route.fulfill({ json: pending ? [pending] : [] }));
    await page.route('**/api/submissions/*', route => route.fulfill({ json: pending }));
    await page.route('**/api/threads/thread-2/messages', route => {
      sends++;
      pending = { id: route.request().postDataJSON().clientSubmissionId, threadId: 'thread-2', state: 'outcome-unknown', message: 'Outcome unknown' };
      return route.fulfill({ json: pending });
    });
    await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
    await page.getByLabel('Message', { exact: true }).fill('Captured text');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('#submission-status')).toContainText('Outcome unknown');
    if (edited) await page.getByLabel('Message', { exact: true }).fill('Newer unsent edits');
    pending = { ...pending, state: 'completed', turnId: 'confirmed-turn' };
    await page.reload(); await page.getByRole('button', { name: /Other conversation/ }).click();
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue(edited ? 'Newer unsent edits' : '');
    await expect(page.locator('#transcript')).toContainText('Captured text');
    await expect(page.locator('.local-message')).toHaveCount(0);
    const storage = await page.evaluate(() => localStorage.getItem('pocket-drafts-v1'));
    expect(storage ?? '').not.toContain('Captured text');
    expect(sends).toBe(1);
  });
}

for (const storage of ['malformed', 'unavailable']) {
  test(`${storage} draft storage keeps the composer usable`, async ({ page }) => {
    await page.addInitScript(mode => {
      if (mode === 'malformed') localStorage.setItem('pocket-drafts-v1', '{');
      else Object.defineProperty(window, 'localStorage', { get: () => { throw new DOMException('Storage blocked', 'SecurityError'); } });
    }, storage);
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    await routeHistory(page, () => history(otherScratchThread, longTranscript(4)));
    await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
    await pair(page); await page.getByRole('button', { name: /Other conversation/ }).click();
    await page.getByLabel('Message', { exact: true }).fill('Memory fallback');
    await page.getByRole('button', { name: 'Conversations' }).click();
    await page.getByRole('button', { name: /Other conversation/ }).click();
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Memory fallback');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    expect(errors).toEqual([]);
  });
}

test('existing session drafts migrate to persistent storage without losing text', async ({ page }) => {
  await page.goto('/');
  await pair(page);
  await page.evaluate(() => sessionStorage.setItem('pocket-drafts-v1', JSON.stringify({ version: 1, drafts: [['thread-2', 'Earlier session draft']], pending: [] })));
  await page.reload();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Earlier session draft');
  expect(await page.evaluate(() => sessionStorage.getItem('pocket-drafts-v1'))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('pocket-drafts-v1'))).toContain('Earlier session draft');
});

test('system error shows the actual turn error and allows explicit recovery while unknown sends remain locked', async ({ page }) => {
  const message = 'You have hit your usage limit. Try again at Dec 2, 10:20 AM.';
  const failed = { ...scratchThread, status: { type: 'systemError', activeFlags: [] }, latestTurn: { id: 'failed-turn', status: 'failed', error: message } };
  await routeHistory(page, () => history(failed, []));
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  await page.route('**/api/submissions/*', route => route.fulfill({ status: 404, json: { error: 'not-found' } }));
  let sends = 0;
  await page.route('**/api/threads/*/messages', route => {
    sends++;
    return route.fulfill({ json: { id: route.request().postDataJSON().clientSubmissionId, threadId: 'thread-1', state: 'outcome-unknown', message: 'Outcome unknown. Check send status.' } });
  });
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#activity')).toHaveText('Turn failed');
  await expect(page.locator('#submission-status')).toHaveText(message);
  await page.locator('#draft').fill('Keep this draft');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  expect(sends).toBe(0);
  await page.screenshot({ path: '.local/send-system-error.png' });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#submission-status')).toContainText('Outcome unknown');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await expect(page.locator('#draft')).toHaveValue('Keep this draft');
  await page.reload(); await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  expect(sends).toBe(1);
});

test('a failed turn updates the sidebar without opening the chat and stays in earlier history after recovery', async ({ page }) => {
  const message = 'Error running remote compact task: stream disconnected before completion: SOCKS5 upstream closed before response headers';
  const failure = entry(0, { id: 'pocket:turn-failure', type: 'turnFailure', text: message });
  const messages = longTranscript(70).slice(1);
  let latest = { id: failure.turnId, status: 'inProgress' };
  // The daemon may still report active metadata when the turn has failed.
  const thread = () => ({ ...scratchThread, status: { type: 'active', activeFlags: [] }, latestTurn: latest });
  await page.route('**/api/threads/thread-1/history*', route => {
    const older = new URL(route.request().url()).searchParams.has('cursor');
    return route.fulfill({ json: older
      ? history(thread(), [failure, ...messages.slice(0, 19)])
      : history(thread(), messages.slice(19), 'older') });
  });
  await pair(page);
  await page.route('**/api/threads', route => route.fulfill({ json: [thread()] }));
  await page.reload();
  const row = page.locator('[data-thread-id="thread-1"]');
  await expect(row.locator('.thread-state')).toHaveAttribute('aria-label', 'Working');
  latest = { ...latest, status: 'failed' };
  await expect(row.locator('.thread-state')).toHaveAttribute('aria-label', 'Turn failed', { timeout: 8000 });
  await expect(page.locator('#conversation')).toBeHidden();
  latest = { id: messages.at(-1)!.turnId, status: 'completed' };
  await expect(row.locator('.thread-state.failed')).toHaveCount(0, { timeout: 8000 });

  await page.reload();
  await row.click();
  await expect(page.locator('#transcript')).toContainText('Codex message 69');
  const earlier = page.getByRole('button', { name: 'Load earlier messages', exact: true });
  await expect(earlier).toBeAttached();
  await earlier.evaluate((button: HTMLButtonElement) => button.click());
  const errors = page.locator('#transcript .turn-failure');
  await expect(errors.locator('p')).toHaveText(message);
  await expect(errors).toHaveCount(1);
  await expect(page.locator('#transcript > article').first()).toHaveClass(/turn-failure/);
});

test('mobile list fills the screen despite a stale keyboard viewport', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height: 416, width: 390, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: viewport });
  });
  await pair(page);
  const height = () => page.locator('#app').evaluate(el => el.getBoundingClientRect().height);
  await expect.poll(height).toBe(844);
  await page.getByRole('button', { name: 'Search workspace', exact: true }).click();
  const search = page.getByRole('searchbox');
  await search.fill('Scratch');
  await expect.poll(height).toBe(416);
  // No viewport resize or rotation follows the keyboard dismissal.
  await search.blur();
  await expect.poll(height).toBe(844);
  await expect(search).toHaveValue('Scratch');
  await page.screenshot({ path: '.local/viewport-list-recovery.png' });
});

test('Stop targets the displayed turn, keeps the draft, and disappears when interrupted', async ({ page }) => {
  let active = true;
  const thread = () => ({
    ...otherScratchThread,
    status: { type: active ? 'active' : 'idle', activeFlags: [] },
    latestTurn: { id: 'desktop-turn', status: active ? 'inProgress' : 'interrupted' },
  });
  await routeHistory(page, () => history(thread(), longTranscript(3)));
  await pair(page);
  await page.getByRole('button', { name: /Other conversation/ }).click();
  const stop = page.getByRole('button', { name: 'Stop response' });
  await expect(stop).toBeEnabled();
  await page.locator('#draft').fill('Draft for the next turn');
  let calls = 0;
  await page.route('**/api/threads/thread-2/interrupt', async route => {
    calls++;
    expect(route.request().postDataJSON()).toEqual({ turnId: 'desktop-turn' });
    active = false;
    await route.fulfill({ json: { threadId: 'thread-2', turnId: 'desktop-turn' } });
  });
  await stop.click();
  await expect(stop).toBeHidden();
  await expect(page.locator('#submission-status')).toContainText('Response stopped.');
  await expect(page.locator('#draft')).toHaveValue('Draft for the next turn');
  await expect(page.locator('#send')).toBeEnabled();
  expect(calls).toBe(1);
});

test('a disconnect is visible on mobile and a desktop stop is retained after reconnect', async ({ page }) => {
  let connection = 'connected';
  let interrupted = false;
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  const stopped = { turnId: 'desktop-turn', item: { id: 'pocket:turn-stopped', type: 'turnStopped', status: 'interrupted' } };
  const thread = () => ({ ...scratchThread, status: { type: 'active', activeFlags: [] }, latestTurn: interrupted
    ? { id: 'next-turn', status: 'inProgress' }
    : { id: stopped.turnId, status: 'inProgress' } });
  await page.addInitScript(() => {
    class TestEventSource extends EventTarget {
      static CLOSED = 2;
      static current?: TestEventSource;
      readyState = 1;
      onerror?: (event: Event) => void;
      constructor() {
        super();
        TestEventSource.current = this;
        this.addEventListener('error', event => this.onerror?.(event));
        queueMicrotask(() => this.dispatchEvent(new Event('ready')));
      }
      close() { this.readyState = TestEventSource.CLOSED; }
    }
    Object.defineProperty(window, 'EventSource', { value: TestEventSource });
  });
  await page.route('**/api/status', route => connection === 'unreachable' ? route.abort() : route.fulfill({ json: { connection } }));
  await routeHistory(page, () => history(thread(), interrupted ? [stopped, entry(1, { type: 'agentMessage', text: 'Next response' })] : []));
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.getByRole('button', { name: 'Stop response' })).toBeEnabled();
  await page.locator('#draft').fill('Keep the draft through the outage');
  const emit = (type: string, data?: object) => page.evaluate(({ type, data }) => {
    (EventSource as typeof EventSource & { current: EventSource }).current.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }, { type, data });

  connection = 'offline';
  await emit('connection', { connection });
  await expect(page.locator('#connection')).toHaveText('Codex offline');
  await expect(page.locator('#connection')).toBeVisible();
  await expect(page.locator('#send')).toBeDisabled();
  connection = 'unreachable';
  await emit('error');
  await expect(page.locator('#connection')).toHaveText('Reconnecting');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#connection')).toHaveText('Pocket offline');
  await expect(page.locator('#draft')).toHaveValue('Keep the draft through the outage');

  connection = 'connected';
  interrupted = true;
  await emit('connection', { connection });
  const row = page.locator('#transcript .turn-stopped');
  await expect(row).toHaveText('Response stopped.');
  await expect(page.locator('#transcript')).toContainText('Next response');
  await expect(page.locator('#connection')).toBeHidden();
  await expect(page.locator('#draft')).toHaveValue('Keep the draft through the outage');
  await expect(page.locator('#send')).toBeEnabled();
  const stopStillEnabled = await page.evaluate(notice => {
    (EventSource as typeof EventSource & { current: EventSource }).current.dispatchEvent(new MessageEvent('change', { data: JSON.stringify(notice) }));
    const stop = document.querySelector<HTMLButtonElement>('#stop')!;
    return !stop.hidden && !stop.disabled;
  }, { method: 'turn/completed', turnStatus: 'interrupted', turnId: stopped.turnId });
  expect(stopStillEnabled).toBe(true);
  await expect(page.locator('#announcement')).toHaveText('Response stopped.');
  await emit('ready');
  await expect(row).toHaveCount(1);
});

test('foregrounding catches up over HTTP while the live stream keeps failing', async ({ page }) => {
  let updated = false;
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  await page.route('**/api/status', route => route.fulfill({ json: { connection: 'connected' } }));
  await page.addInitScript(() => {
    class BrokenEventSource extends EventTarget {
      static CLOSED = 2;
      static current?: BrokenEventSource;
      readyState = 0;
      onerror?: () => void;
      constructor() {
        super();
        BrokenEventSource.current = this;
        this.addEventListener('error', () => this.onerror?.());
        queueMicrotask(() => this.dispatchEvent(new Event('error')));
      }
      close() { this.readyState = BrokenEventSource.CLOSED; }
    }
    Object.defineProperty(window, 'EventSource', { value: BrokenEventSource });
  });
  await routeHistory(page, () => history(scratchThread, [entry(1, { type: 'agentMessage', text: updated ? 'Updated on desktop' : 'Original reply' })]));
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#transcript')).toContainText('Original reply');
  await expect(page.locator('#connection')).toBeHidden();
  await page.locator('#draft').fill('Still my draft');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  updated = true;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#transcript')).toContainText('Updated on desktop');
  await expect(page.locator('#connection')).toBeHidden();
  await page.evaluate(() => (EventSource as typeof EventSource & { current: EventSource }).current.dispatchEvent(new Event('error')));
  await expect(page.locator('#connection')).toBeHidden();
  await expect(page.locator('#draft')).toHaveValue('Still my draft');
  await expect(page.locator('#send')).toBeEnabled();
});

test('compact mobile composer fits alongside the actions and the header can open a new chat', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  await routeHistory(page, () => history(scratchThread, longTranscript(3)));
  await pair(page);
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  const draft = page.getByRole('textbox', { name: 'Message', exact: true });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await expect(draft).toBeVisible();
  await expect(page.locator('#transcript')).toContainText('message 2');
  const initialBox = (await draft.boundingBox())!;
  const controls = (await send.boundingBox())!;
  expect(initialBox.x + initialBox.width).toBeLessThanOrEqual(controls.x + 1);
  expect(Math.abs(initialBox.y - controls.y)).toBeLessThanOrEqual(1);
  const text = 'First line\nSecond line\nThird line';
  await draft.fill(text);
  expect((await draft.boundingBox())!.height).toBeGreaterThan(initialBox.height);
  await expect(send).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.getByRole('button', { name: 'Start a new chat', exact: true }).click();
  await expect(page.getByRole('region', { name: 'New chat', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to conversations', exact: true }).click();
  await expect(draft).toHaveValue(text);
});

test('mobile workspace opens chats, previews projects, and passes the first message to project selection', async ({ page }) => {
  await pair(page);
  const welcome = page.getByRole('region', { name: 'No conversation selected' });
  const composer = page.getByRole('textbox', { name: 'Message for a new conversation' });
  await expect(welcome).toBeVisible();
  const project = page.locator('#home-project-rows').getByRole('button', { name: 'ui-regressions', exact: true });
  await expect(project).toBeVisible();
  const drawer = page.getByRole('button', { name: 'Conversations', exact: true });
  await drawer.click();
  await expect(page.locator('#filter')).toBeHidden();
  await expect.poll(() => page.locator('#welcome').evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Search chats', exact: true }).click();
  await expect(page.locator('#filter')).toBeFocused();
  await page.locator('#drawer-settings-slot').getByLabel('Settings', { exact: true }).click();
  await expect(page.getByRole('button', { name: /Reply sound/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Close conversations', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Search workspace', exact: true })).toBeVisible();
  await composer.fill('Open this project after choosing it.');
  await page.getByRole('button', { name: 'Continue to project selection', exact: true }).click();
  await expect(page.getByRole('region', { name: 'New chat', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message for new chat' })).toHaveValue('Open this project after choosing it.');
  await page.getByRole('button', { name: 'Back to conversations', exact: true }).click();
  await project.click();
  await expect(project).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.home-project-chats').getByRole('button', { name: /Scratch conversation/ })).toBeVisible();
  await page.getByRole('button', { name: 'New chat in ui-regressions', exact: true }).click();
  await expect(page.locator('#new-session-project-path')).toHaveText('/scratch/ui-regressions');
  await expect(page.getByRole('textbox', { name: 'Message for new chat' })).toHaveValue('Open this project after choosing it.');
});

test.describe('Chinese settings', () => {
  test.use({ locale: 'zh-CN' });
  test('shows clear labels and the current notification states', async ({ page }) => {
    let enabled = true;
    await page.route('**/api/notifications', route => {
      if (route.request().method() === 'POST') {
        expect(route.request().postDataJSON()).toEqual({ enabled: false });
        enabled = false;
      }
      return route.fulfill({ json: { enabled } });
    });
    await pair(page);
    await page.getByRole('button', { name: 'Conversations', exact: true }).click();
    await page.getByLabel('设置', { exact: true }).click();

    const settings = page.locator('.settings-panel');
    const sound = settings.getByRole('button', { name: '回复提示音' });
    const push = settings.getByRole('button', { name: '系统通知' });
    await expect(settings.getByText('此设备已配对')).toBeVisible();
    await expect(sound).toHaveAttribute('aria-pressed', 'false');
    await expect(sound).toContainText('已关闭');
    await sound.click();
    await expect(sound).toContainText('已开启');
    await expect(push).toHaveAttribute('aria-pressed', 'true');
    await push.click();
    await expect(push).toHaveAttribute('aria-pressed', 'false');
    await expect(push).toContainText('已关闭');
    await expect(settings.getByRole('button', { name: '刷新页面' })).toBeVisible();
    await expect(settings.getByRole('button', { name: '解除此设备配对' })).toBeVisible();
  });
});

test.describe('Mobile drawer swipes', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('opens from the left, closes with a left swipe, and leaves draft and code scroll alone', async ({ page, context }) => {
    await routeHistory(page, () => history(scratchThread, [
      entry(1, { type: 'agentMessage', text: '```text\n' + 'long output '.repeat(30) + '\n```' }),
    ]));
    await pair(page);
    await page.getByRole('button', { name: /Scratch conversation/ }).tap();
    const draft = page.locator('#draft');
    await draft.fill('Keep this draft');
    await draft.blur();
    const code = page.locator('.code-block');
    await expect(code).toBeVisible();
    const client = await context.newCDPSession(page);
    const swipe = async (startX: number, startY: number, endX: number, endY: number) => {
      await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y: startY }] });
      for (let step = 1; step <= 4; step++) {
        await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{
          x: startX + (endX - startX) * step / 4, y: startY + (endY - startY) * step / 4,
        }] });
      }
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const app = page.locator('#app');
    const bounds = (await code.boundingBox())!;
    await swipe(bounds.x + 8, bounds.y + 8, bounds.x + 130, bounds.y + 8);
    await expect(app).toHaveAttribute('data-drawer', 'closed');
    await swipe(26, 230, 35, 390);
    await expect(app).toHaveAttribute('data-drawer', 'closed');
    await swipe(26, 330, 172, 337);
    await expect(app).toHaveAttribute('data-drawer', 'open');
    await swipe(245, 320, 95, 329);
    await expect(app).toHaveAttribute('data-drawer', 'closed');
    await expect(draft).toHaveValue('Keep this draft');
  });
});
