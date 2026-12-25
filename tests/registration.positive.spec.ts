import { expect, test } from '../src/fixtures/index.fixture';

test('Login here link should be visible', async ({ pages }) => {
  await pages.registerPage.goto();

  await expect(pages.registerPage.loginHereLink).toBeVisible();
});
