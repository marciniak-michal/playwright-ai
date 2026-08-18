import { expect, test } from '../src/fixtures/index.fixture';

test('Number of tokens used by self-healing layer', async ({ pages }) => {
  await pages.registerPage.goto();

  await expect(pages.registerPage.loginHereLink).toBeVisible();
});
