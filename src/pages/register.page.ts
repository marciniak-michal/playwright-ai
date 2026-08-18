import { type Locator, type Page } from '@playwright/test';
import { PAGE_URLS } from '../constants/pageUrls';
import { BasePage } from './base.page';

/** Page object for the registration flow, including form submission helpers. */
export class RegisterPage extends BasePage {
  readonly PAGE_URL = PAGE_URLS.REGISTER;
  readonly loginHereLink: Locator;

  constructor(page: Page) {
    super(page);
    this.loginHereLink = page.getByTestId('back-to-login-page-link');
  }
}
