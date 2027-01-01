import { expect, test } from '@playwright/test';

test('auto-discovered model combobox, masked API keys, presets, fixed timeout, and connectivity test work across light, dark, and mobile', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await page.getByLabel('Admin token').fill('test-admin-credential');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Models', exact: true }).click();
  await expect(page).toHaveURL('http://127.0.0.1:4199/');
  await expect(
    page.getByRole('heading', { name: 'Models', exact: true }),
  ).toBeVisible();

  const initial = await (await page.request.get('/admin/model')).json();
  try {
    const primary = page.locator('[data-provider]').first();

    // Timeout input is fixed (removed from UI) and configured API key shows a masked preview.
    await expect(page.getByLabel('Timeout (s)')).toHaveCount(0);
    await expect(primary.locator('[data-key-preview]')).toContainText('••••');

    // Models auto-discover in background without clicking a manual Discover button.
    const modelInput = primary.getByLabel('Model');
    await modelInput.click();
    const popover = primary.locator('[data-combobox-popover]');
    await expect(popover).toBeVisible();
    await expect(popover.locator('[data-combobox-meta]')).toContainText(
      '3 models',
    );
    await expect(
      popover.getByRole('option', { name: /deepseek-chat/ }),
    ).toBeVisible();
    await expect(
      popover.getByRole('option', { name: /qwen2\.5:14b/ }),
    ).toBeVisible();

    // Typing filters discovered models live and offers custom model selection.
    await modelInput.fill('qwen');
    await expect(
      popover.getByRole('option', { name: /qwen2\.5:14b/ }),
    ).toBeVisible();
    await expect(
      popover.getByRole('option', { name: /deepseek-chat/ }),
    ).toHaveCount(0);
    await expect(
      popover.getByRole('option', { name: /Use "qwen"/ }),
    ).toBeVisible();

    // Selecting a discovered option fills Model and closes the popover.
    await popover.getByRole('option', { name: /qwen2\.5:14b/ }).click();
    await expect(modelInput).toHaveValue('qwen2.5:14b');
    await expect(popover).not.toBeVisible();

    // Test connectivity against the live fixture before saving.
    await primary
      .getByRole('button', { name: 'Test connection', exact: true })
      .click();
    const probeStatus = primary.locator('[data-probe-status]');
    await expect(probeStatus).toBeVisible();
    await expect(probeStatus).toContainText('Connected · qwen2.5:14b');
    await expect(probeStatus).toContainText('JSON OK');

    // Reopen combobox to capture full-page screenshots with dropdown + probe open.
    await modelInput.click();
    await expect(popover).toBeVisible();
    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({
        path: testInfo.outputPath(`models-redesign-${colorScheme}.png`),
        fullPage: true,
        animations: 'disabled',
      });
    }

    // Verify 390px mobile layout has zero horizontal overflow with dropdown + probe open.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath('models-redesign-mobile.png'),
      fullPage: true,
      animations: 'disabled',
    });

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.keyboard.press('Escape');
    await expect(popover).not.toBeVisible();

    // Typing a custom model ID works alongside dropdown discovery and persists on save.
    await modelInput.fill('custom/my-model');
    await expect(
      popover.getByRole('option', { name: /Use "custom\/my-model"/ }),
    ).toBeVisible();
    await popover
      .getByRole('option', { name: /Use "custom\/my-model"/ })
      .click();
    await expect(modelInput).toHaveValue('custom/my-model');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#notice')).toContainText('Settings saved.');
    await page.reload();
    await expect(
      page.locator('[data-provider]').first().getByLabel('Model'),
    ).toHaveValue('custom/my-model');

    // Failed connectivity test escapes upstream messages safely.
    await page.route('**/admin/model/test', (route) =>
      route.fulfill({
        status: 200,
        json: {
          ok: false,
          latency_ms: 42,
          model: 'custom/my-model',
          transport: null,
          json_valid: false,
          usage: null,
          error: {
            code: 'ai_auth',
            failure_class: 'auth',
            http_status: 401,
            upstream_request_id: 'req_bad',
            message: '<img src=x onerror="window.probeXss=true"> bad key',
          },
        },
      }),
    );
    await page
      .locator('[data-provider]')
      .first()
      .getByRole('button', { name: 'Test connection', exact: true })
      .click();
    const errStatus = page
      .locator('[data-provider]')
      .first()
      .locator('[data-probe-status]');
    await expect(errStatus).toContainText('Authentication failed (HTTP 401)');
    await expect(errStatus).toContainText(
      '<img src=x onerror="window.probeXss=true"> bad key',
    );
    expect(await page.evaluate(() => 'probeXss' in window)).toBe(false);
    await page.unroute('**/admin/model/test');

    // Adding a provider and picking a local port preset populates URL, ID, and HTTP hint.
    await page.getByRole('button', { name: 'Add provider' }).click();
    const added = page.locator('[data-provider]').last();
    await added.getByLabel('Service preset').selectOption('ollama');
    await expect(added.getByLabel('API Base URL')).toHaveValue(
      'http://localhost:11434/v1',
    );
    await expect(added.getByLabel('Provider ID')).toHaveValue('ollama');
    await expect(added.locator('[data-http-warning]')).toBeVisible();
    await expect(
      added.getByRole('button', { name: 'Remove ollama', exact: true }),
    ).toBeVisible();

    // Capture full-site dark screenshots for visual audit and verify URL stays clean at /.
    for (const [label, file] of [
      ['Entries', 'entries-dark.png'],
      ['Tasks', 'tasks-dark.png'],
      ['System', 'system-dark.png'],
    ] as const) {
      await page.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL('http://127.0.0.1:4199/');
      await expect(page.locator('.page-heading')).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(file),
        fullPage: true,
        animations: 'disabled',
      });
    }

    expect(errors).toEqual([]);
  } finally {
    const latest = await (await page.request.get('/admin/model')).json();
    const restoredProviders = initial.providers.map(
      ({
        health,
        api_key_configured,
        api_key_preview,
        ...provider
      }: Record<string, unknown>) => {
        void health;
        void api_key_configured;
        void api_key_preview;
        return provider;
      },
    );
    await page.request.put('/admin/model', {
      headers: { Origin: 'http://127.0.0.1:4199' },
      data: {
        revision: latest.revision,
        failover: initial.failover,
        providers: restoredProviders,
      },
    });
  }
});
