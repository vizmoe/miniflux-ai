import { expect, test } from '@playwright/test';
import { serviceFixture } from '../helpers.js';

test('opens console directly without login when server.admin_token is unset', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const fixture = await serviceFixture(
    'ai:\n  providers: []\nserver:\n  admin_token: null\n',
  );
  const baseUrl = await fixture.app.listen({ host: '127.0.0.1', port: 0 });
  try {
    await page.goto(`${baseUrl}/`);
    await expect(page).toHaveURL(`${baseUrl}/`);
    await expect(
      page.getByRole('heading', { name: 'Overview', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Sign in', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Sign out', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText('Add a provider to start processing entries.'),
    ).toBeVisible();

    await page.getByRole('link', { name: 'Configure', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/`);
    await expect(
      page.getByRole('heading', { name: 'Models', exact: true }),
    ).toBeVisible();

    const card = page.locator('[data-provider]').first();
    await card.getByLabel('Provider ID').fill('primary');
    await card.getByLabel('API Base URL').fill('https://ai.test/v1');
    await card.getByLabel('API Key').fill('tokenless-provider-key');
    await card.getByLabel('Model').fill('test-model');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#notice')).toContainText('Settings saved.');

    await page.reload();
    await expect(page).toHaveURL(`${baseUrl}/`);
    await expect(
      page.locator('[data-provider]').first().getByLabel('Model'),
    ).toHaveValue('test-model');
    await expect(
      page.locator('[data-provider]').first().locator('[data-key-preview]'),
    ).toHaveText('toke••••-key');
    expect(errors).toEqual([]);
  } finally {
    await fixture.close();
  }
});
