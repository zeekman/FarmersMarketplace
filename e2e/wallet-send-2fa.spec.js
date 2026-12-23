import { test, expect } from '@playwright/test';

/**
 * E2E coverage for issue #1887: a wallet send that triggers the backend
 * 2FA step-up challenge must open the shared StepUpModal, accept a TOTP or
 * recovery code, and retry the original request once with the proof.
 */

test.describe('Wallet send with 2FA step-up', () => {
  test.beforeEach(async ({ page }) => {
    // Seed an authenticated session with 2FA enabled.
    await page.addInitScript(() => {
      window.localStorage.setItem('token', 'e2e-2fa-token');
      window.localStorage.setItem('user', JSON.stringify({ id: 'e2e-user', twoFactorEnabled: true }));
    });
  });

  test('prompts for a step-up code and retries the send once', async ({ page }) => {
    let sendAttempts = 0;
    let receivedProof = null;

    await page.route('**/wallet/send', async (route) => {
      sendAttempts += 1;
      const headers = route.request().headers();
      const proof = headers['x-step-up-token'] || headers['x-2fa-code'] || null;

      if (!proof) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'step_up_required',
            code: 'STEP_UP_REQUIRED',
            message: 'Two-factor authentication required',
          }),
        });
        return;
      }

      receivedProof = proof;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, txHash: '0xabc123' }),
      });
    });

    await page.goto('/wallet');

    // Trigger a send from the wallet UI.
    await page.getByLabel(/recipient/i).fill('0x000000000000000000000000000000000000dEaD');
    await page.getByLabel(/amount/i).fill('0.01');
    await page.getByRole('button', { name: /send/i }).click();

    // The shared StepUpModal should appear and be accessible.
    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('aria-modal', 'true');

    const codeInput = modal.getByLabel(/verification code|recovery code/i);
    await expect(codeInput).toBeVisible();
    await expect(codeInput).toHaveAttribute('autocomplete', 'one-time-code');
    await expect(codeInput).toHaveAttribute('inputmode', 'numeric');

    // Enter a TOTP code and confirm.
    await codeInput.fill('123456');
    await modal.getByRole('button', { name: /confirm|verify/i }).click();

    // The original request is retried exactly once with the proof.
    await expect.poll(() => sendAttempts).toBe(2);
    expect(receivedProof).toBeTruthy();
    await expect(page.getByText(/0xabc123|sent|success/i)).toBeVisible();
  });

  test('cancelling the step-up modal rejects the send', async ({ page }) => {
    let sendAttempts = 0;

    await page.route('**/wallet/send', async (route) => {
      sendAttempts += 1;
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'step_up_required',
          code: 'STEP_UP_REQUIRED',
          message: 'Two-factor authentication required',
        }),
      });
    });

    await page.goto('/wallet');

    await page.getByLabel(/recipient/i).fill('0x000000000000000000000000000000000000dEaD');
    await page.getByLabel(/amount/i).fill('0.01');
    await page.getByRole('button', { name: /send/i }).click();

    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();

    await modal.getByRole('button', { name: /cancel/i }).click();
    await expect(modal).toBeHidden();

    // No retry should occur after cancellation.
    expect(sendAttempts).toBe(1);
    await expect(page.getByText(/cancelled|canceled/i)).toBeVisible();
  });
});
