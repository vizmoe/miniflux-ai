import { expect, test } from '@playwright/test';

test('model presets, discovery, selection, and connectivity testing work across light, dark, and mobile', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/console/#model');
  await page.getByLabel('Admin token').fill('test-admin-credential');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Models', exact: true }),
  ).toBeVisible();

  const initial = await (await page.request.get('/admin/model')).json();
  try {
    // Common local service ports are documented in the reference panel.
    await expect(
      page.getByRole('heading', { name: 'Common service ports', exact: true }),
    ).toBeVisible();
    await expect(page.getByText(':11434/v1', { exact: true })).toBeVisible();
    await expect(page.getByText(':1234/v1', { exact: true })).toBeVisible();
    await expect(page.getByText(':8000/v1', { exact: true })).toBeVisible();

    const primary = page.locator('[data-provider]').first();

    // Discover models using the saved API key without retyping it.
    await primary
      .getByRole('button', { name: 'Discover models', exact: true })
      .click();
    const discovery = primary.locator('[data-discovery-panel]');
    await expect(discovery).toBeVisible();
    await expect(discovery).toContainText('3 models');
    await expect(discovery).toContainText('GET /v1/models');

    // Filter discovered models and pick one into the Model field.
    const filter = discovery.getByRole('searchbox');
    await filter.fill('qwen');
    await expect(
      discovery.getByRole('button', { name: /qwen2\.5:14b/ }),
    ).toBeVisible();
    await expect(
      discovery.getByRole('button', { name: /deepseek-chat/ }),
    ).not.toBeVisible();
    await discovery.getByRole('button', { name: /qwen2\.5:14b/ }).click();
    await expect(primary.getByLabel('Model')).toHaveValue('qwen2.5:14b');
    await expect(
      discovery.getByRole('button', { name: /qwen2\.5:14b/ }),
    ).toHaveAttribute('aria-pressed', 'true');
    await filter.fill('');

    // Test connectivity against the live fixture before saving.
    await primary
      .getByRole('button', { name: 'Test connection', exact: true })
      .click();
    const probeStatus = primary.locator('[data-probe-status]');
    await expect(probeStatus).toBeVisible();
    await expect(probeStatus).toContainText('Connected · qwen2.5:14b');
    await expect(probeStatus).toContainText('JSON mode OK');
    await expect(probeStatus).toContainText('30 tokens');

    // Capture visual screenshots in dark & light modes with discovery + probe open.
    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({
        path: testInfo.outputPath(`models-tools-${colorScheme}.png`),
        fullPage: true,
        animations: 'disabled',
      });
    }

    // Verify 390px mobile layout has zero horizontal overflow with discovery + probe open.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath('models-tools-mobile.png'),
      fullPage: true,
      animations: 'disabled',
    });

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: 'dark' });

    // Save selected discovered model and confirm persistence across reload.
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#notice')).toContainText('Settings saved.');
    await page.reload();
    await expect(
      page.locator('[data-provider]').first().getByLabel('Model'),
    ).toHaveValue('qwen2.5:14b');

    // Failed connectivity test escapes upstream messages safely.
    await page.route('**/admin/model/test', (route) =>
      route.fulfill({
        status: 200,
        json: {
          ok: false,
          latency_ms: 42,
          model: 'qwen2.5:14b',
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

    expect(errors).toEqual([]);
  } finally {
    // Restore original model configuration so other browser specs remain independent.
    const latest = await (await page.request.get('/admin/model')).json();
    const restoredProviders = initial.providers.map(
      ({
        health,
        api_key_configured,
        ...provider
      }: Record<string, unknown>) => {
        void health;
        void api_key_configured;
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
