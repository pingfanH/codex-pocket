import { test, expect } from '@playwright/test';
test('390px local picker, safe transcript, paging, drafts, live output and reconnect', async ({ page, request }) => {
  await page.goto('/');
  const code = await (await request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click(); await expect(page.getByRole('button', { name: /Scratch conversation/ })).toBeVisible();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.getByText('Hello from the desktop')).toBeVisible();
  await expect(page.locator('#transcript img')).toHaveCount(0);
  await expect(page.locator('#transcript')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await page.getByLabel('Message', { exact: true }).fill('  draft\n unchanged  ');
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await expect(page.getByText('Earlier history', { exact: true })).toBeVisible();
  await request.get('http://127.0.0.1:44319/change'); await expect(page.getByText('Live desktop update')).toBeVisible();
  await expect(page.getByText('Hello from the desktop')).toHaveCount(0);
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('  draft\n unchanged  ');
  await expect(page.locator('#transcript .agentMessage')).toHaveCount(1);
  await page.context().setOffline(true); await page.context().setOffline(false); await page.reload();
  await page.getByRole('button', { name: /Scratch conversation/ }).click(); await expect(page.getByText('Live desktop update')).toBeVisible();
  const exactText = '  browser message\n🙂 café  ';
  await page.getByLabel('Message', { exact: true }).fill(exactText);
  const outgoing = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  expect((await outgoing).postDataJSON().text).toBe(exactText);
  await expect(page.getByText('Mock reply', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  await expect(page.locator('#submission-status')).toHaveAttribute('data-state', 'completed');
  await expect(page.locator('#submission-status')).toHaveText('');
  await expect(page.locator('#check-submission')).toBeHidden();
  // Delay the first thread's HTTP response while navigating and editing another draft.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/messages', async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }); });
  await page.getByLabel('Message', { exact: true }).fill('first thread text');
  const target = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  expect((await target).url()).toContain('/thread-1/messages');
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await page.getByLabel('Message', { exact: true }).fill('second thread draft');
  release();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('second thread draft');
  await expect(page.locator('#submission-status')).toHaveText('');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});


test('turn controls use the model catalog and send the selected settings', async ({ page, request }) => {
  await page.goto('/');
  const code = await (await request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  const composer = page.locator('#conversation-options');
  const model = composer.getByRole('combobox', { name: 'Model', exact: true });
  const reasoning = composer.getByRole('combobox', { name: 'Reasoning', exact: true });
  await expect(model.locator('option[value="mock-deep"]')).toHaveCount(1);
  await model.selectOption('mock-deep');
  await reasoning.selectOption('high');
  await model.selectOption('mock-fast');
  await expect(reasoning).toHaveValue('');
  await expect(reasoning.locator('option[value="high"]')).toHaveCount(0);
  await model.selectOption('mock-deep');
  await reasoning.selectOption('high');
  page.once('dialog', dialog => dialog.dismiss());
  const permission = composer.getByRole('combobox', { name: 'Permissions', exact: true });
  await permission.selectOption('full-access');
  await expect(permission).toHaveValue('');
  await permission.selectOption('workspace-write');
  await page.getByLabel('Message', { exact: true }).fill('use preferences');
  const outgoing = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  expect((await outgoing).postDataJSON().options).toEqual({ model: 'mock-deep', effort: 'high', permission: 'workspace-write' });
  await expect(page.locator('#submission-status')).toHaveAttribute('data-state', 'completed');
});

test('paired web settings offer a one-time Android QR code for the chosen network', async ({ page, request }) => {
  await page.goto('/');
  const code = await (await request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await expect(page.getByRole('button', { name: /Scratch conversation/ })).toBeVisible();
  await page.getByRole('button', { name: 'Conversations', exact: true }).click();
  await page.getByLabel('Settings', { exact: true }).click();
  await page.getByRole('button', { name: 'Pair Lunel Android' }).click();
  const dialog = page.getByRole('dialog', { name: 'Pair Lunel Android' });
  const qr = dialog.getByRole('img', { name: /Lunel Connect pairing QR/ });
  await expect(qr).toHaveAttribute('src', /^data:image\/png;base64,/);
  const address = dialog.getByRole('combobox', { name: 'Server address' });
  await expect(address).toHaveValue('http://127.0.0.1:44318');
  const initial = await dialog.locator('code').textContent();
  await address.selectOption('http://100.64.1.2:9444');
  await expect(dialog.locator('code')).toHaveText(/^(?:[a-f0-9]{4}-){5}[a-f0-9]{4}$/);
  const next = await dialog.locator('code').textContent();
  expect(next).not.toBe(initial);
  const useCode = () => request.post('http://127.0.0.1:44318/api/mobile/pair', {
    headers: { 'X-Pocket-Client': 'lunel-android', 'Content-Type': 'application/json' }, data: { code: next },
  });
  expect((await useCode()).status()).toBe(200);
  expect((await useCode()).status()).toBe(401);
  await dialog.getByRole('button', { name: 'Close Android pairing' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#android-pairing-qr')).not.toHaveAttribute('src', /./);
});

test('unknown send survives reload, foreground return and offline reconnect without POST retry; unpair clears content', async ({ page, request }) => {
  await page.goto('/');
  const code = await (await request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#activity')).toHaveText('idle');
  await request.get('http://127.0.0.1:44319/timeout');
  const before = await (await request.get('http://127.0.0.1:44319/counts')).json();
  await page.route('**/messages', async route => {
    const response = await route.fetch();
    await request.get('http://127.0.0.1:44319/forget-items');
    await route.fulfill({ response });
  });
  await page.getByLabel('Message', { exact: true }).fill('uncertain message');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('#submission-status')).toContainText('Outcome unknown');
  await expect(page.locator('#check-submission')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.locator('#submission-status')).toContainText('Outcome unknown');
  await expect(page.locator('#check-submission')).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('uncertain message');
  await page.getByLabel('Message', { exact: true }).fill('must stay unsent');
  // Even losing the backend ledger must not unlock the locally retained attempt.
  await page.route('**/api/submissions', route => route.fulfill({ json: [] }));
  await page.route('**/api/submissions/*', route => route.fulfill({ status: 404, json: { error: 'not-found' } }));
  await page.reload();
  await page.getByRole('button', { name: /Scratch conversation/ }).click();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('must stay unsent');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.locator('#activity')).toHaveText('idle');
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  await page.getByRole('button', { name: 'Check send status', exact: true }).click();
  const after = await (await request.get('http://127.0.0.1:44319/counts')).json();
  expect(after.sends).toBe(before.sends + 1);
  await page.getByRole('button', { name: 'Conversations' }).click();
  await page.getByLabel('Settings', { exact: true }).click();
  await page.getByRole('button', { name: 'Unpair this device', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pair this device', exact: true })).toBeVisible();
  await expect(page.locator('#transcript')).toBeEmpty();
  expect((await page.request.get('/api/threads')).status()).toBe(401);
  expect(await page.evaluate(() => localStorage.getItem('pocket-drafts-v1'))).toBeNull();
  await request.get('http://127.0.0.1:44319/normal');
});


test('external link and reopened browser load public shell while preserving paired session', async ({ page, request, browser }) => {
  await page.goto('http://localhost:44319/launch');
  await page.getByRole('link', { name: 'Open Pocket' }).click();
  await expect(page.getByRole('button', { name: 'Pair this device', exact: true })).toBeVisible();
  const code = await (await request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await expect(page.getByRole('button', { name: /Scratch conversation/ })).toBeVisible();
  const state = await page.context().storageState();
  await page.close();
  const reopened = await browser.newContext({ storageState: state });
  try {
    const tab = await reopened.newPage();
    await tab.goto('http://localhost:44319/launch');
    const navigation = tab.waitForRequest(req => req.isNavigationRequest() && req.url() === 'http://127.0.0.1:44318/');
    await tab.getByRole('link', { name: 'Open Pocket' }).click();
    expect((await (await navigation).allHeaders())['sec-fetch-site']).toBe('cross-site');
    await expect(tab.getByRole('button', { name: /Scratch conversation/ })).toBeVisible();
    await expect(tab.getByRole('button', { name: 'Pair this device', exact: true })).toBeHidden();
    expect((await tab.request.get('http://127.0.0.1:44318/api/status', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status()).toBe(403);
  } finally { await reopened.close(); }
});


test('blank loaded sessions are omitted and a real unnamed conversation uses its preview', async ({ page, request }) => {
  await request.get('http://127.0.0.1:44319/picker-fixture');
  await page.goto('/');
  const code = await (await request.get('http://127.0.0.1:44319/code')).text();
  await page.getByLabel('Pairing code').fill(code);
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  const real = page.getByRole('button', { name: /Real unnamed conversation/ });
  await expect(real).toBeVisible();
  await expect(page.locator('.thread[data-thread-id="thread-1"]')).toHaveCount(0);
  await expect(page.getByText('Untitled conversation', { exact: true })).toHaveCount(0);
  await real.click();
  await expect(page.locator('#title')).toHaveText('Real unnamed conversation');
});

test('Chrome reads the public install manifest before pairing', async ({ playwright }) => {
  // Chromium rejects installation in incognito contexts. Use a fresh normal
  // profile to check the app's installability rather than the test context.
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const profile = await mkdtemp(join(tmpdir(), 'pocket-install-manifest-'));
  const context = await playwright.chromium.launchPersistentContext(profile, { headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, baseURL: 'http://127.0.0.1:44318' });
  try {
    const page = context.pages()[0];
    await page.goto('http://127.0.0.1:44318/');
    const session = await page.context().newCDPSession(page);
    await expect.poll(async () => {
      const manifest = await session.send('Page.getAppManifest');
      return manifest.data ? JSON.parse(manifest.data).name : null;
    }).toBe('Codex Pocket');
    const manifest = await session.send('Page.getAppManifest');
    expect(manifest.errors).toEqual([]);
    const { installabilityErrors } = await session.send('Page.getInstallabilityErrors');
    expect(installabilityErrors).toEqual([]);
    for (const size of [192, 512]) {
      const response = await page.request.get(`/icon-${size}.png`);
      expect(response.ok()).toBe(true);
      expect(response.headers()['content-type']).toBe('image/png');
    }
    expect((await page.request.get('/api/threads')).status()).toBe(401);
  } finally { await context.close(); await rm(profile, { recursive: true, force: true }); }
});

test('closing and reopening the app preserves text and uncertain-send protection until unpair', async ({ playwright }) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const profile = await mkdtemp(join(tmpdir(), 'pocket-draft-restart-'));
  let context: Awaited<ReturnType<typeof playwright.chromium.launchPersistentContext>> | undefined;
  let sends = 0;
  const launch = async () => {
    context = await playwright.chromium.launchPersistentContext(profile, { headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const thread = { id: 'thread-1', name: 'Restart draft test', status: { type: 'idle' }, cwd: '/scratch' };
    await context.route('**/api/threads', route => route.fulfill({ json: [thread] }));
    await context.route('**/api/threads/thread-1/history*', route => route.fulfill({ json: { thread, blocked: false, data: [], nextCursor: null } }));
    await context.route('**/api/submissions', route => route.fulfill({ json: [] }));
    await context.route('**/api/submissions/*', route => route.fulfill({ status: 404, json: { error: 'not-found' } }));
    await context.route('**/api/threads/thread-1/messages', route => {
      sends++;
      return route.fulfill({ json: { id: route.request().postDataJSON().clientSubmissionId, threadId: 'thread-1', state: 'outcome-unknown', message: 'Outcome unknown' } });
    });
    const page = context.pages()[0];
    await page.goto('http://127.0.0.1:44318/');
    return page;
  };
  try {
    let page = await launch();
    const code = await (await context!.request.get('http://127.0.0.1:44319/code')).text();
    await page.getByLabel('Pairing code').fill(code);
    await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
    await page.getByRole('button', { name: /Restart draft test/ }).click();
    const text = '  Test after app close\nexact text 📝  ';
    await page.getByLabel('Message', { exact: true }).fill(text);
    await context!.close();
    page = await launch();
    await page.getByRole('button', { name: /Restart draft test/ }).click();
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue(text);
    expect(sends).toBe(0);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('#check-submission')).toBeVisible();
    await context!.close();
    page = await launch();
    await page.getByRole('button', { name: /Restart draft test/ }).click();
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue(text);
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await expect(page.locator('#check-submission')).toBeVisible();
    expect(sends).toBe(1);
    await page.getByRole('button', { name: 'Conversations' }).click();
    await page.getByLabel('Settings', { exact: true }).click();
    await page.getByRole('button', { name: 'Unpair this device', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pair this device', exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('pocket-drafts-v1'))).toBeNull();
  } finally { await context?.close(); await rm(profile, { recursive: true, force: true }); }
});

test('opening generated-image history keeps the daemon connected and sends no embedded image bytes to the browser', async ({ page, request }) => {
  await request.get('http://127.0.0.1:44319/large-image-history');
  try {
    await page.setViewportSize({ width: 1024, height: 844 });
    await page.goto('/');
    const code = await (await request.get('http://127.0.0.1:44319/code')).text();
    await page.getByLabel('Pairing code').fill(code);
    await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
    await page.getByRole('button', { name: /Scratch conversation/ }).click();
    await expect(page.locator('#transcript')).toContainText('Generated image history loaded');
    await expect(page.locator('#connection')).toHaveAttribute('data-state', 'connected');
    const response = await page.request.get('/api/threads/thread-1/history');
    expect(response.ok()).toBe(true);
    const body = await response.text();
    expect(body.length).toBeLessThan(10_000);
    expect(JSON.parse(body).data.find((entry: any) => entry.item.type === 'imageGeneration').item.result).toBeUndefined();
    await page.getByRole('button', { name: /Other conversation/ }).click();
    await expect(page.locator('#connection')).toHaveAttribute('data-state', 'connected');
    await page.getByRole('button', { name: /Scratch conversation/ }).click();
    await expect(page.locator('#transcript')).toContainText('Generated image history loaded');
    await expect(page.locator('#error')).toBeEmpty();
  } finally { await request.get('http://127.0.0.1:44319/change'); }
});

test('a visible phone catches up after a missed desktop notice and a failed foreground reconnect', async ({ page, request }) => {
  let message = 'Before the desktop update';
  let rejectForeground = false;
  let rejected = false;
  const thread = { id: 'thread-1', cwd: '/scratch', name: 'Sync check', status: { type: 'idle' } };
  await page.route('**/api/threads', route => route.fulfill({ json: [thread] }));
  await page.route('**/api/threads/thread-1/history', route => route.fulfill({
    json: { thread, data: [{ turnId: 'turn', item: { type: 'agentMessage', id: 'reply', text: message } }], nextCursor: null },
  }));
  await page.route('**/api/session', route => {
    if (rejectForeground) { rejected = true; return route.abort(); }
    return route.continue();
  });
  await page.goto('/');
  await page.getByLabel('Pairing code').fill(await (await request.get('http://127.0.0.1:44319/code')).text());
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click();
  await page.getByRole('button', { name: /Sync check/ }).click();
  await expect(page.locator('#transcript')).toContainText(message);
  message = 'Desktop update without an event';
  await expect(page.locator('#transcript')).toContainText(message, { timeout: 15500 });
  await page.locator('#draft').fill('keep my draft');
  rejectForeground = true;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete (document as any).hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => rejected).toBe(true);
  message = 'Desktop reply while the phone was offline';
  rejectForeground = false;
  await expect(page.locator('#transcript')).toContainText(message, { timeout: 15500 });
  await expect(page.locator('#draft')).toHaveValue('keep my draft');
});
