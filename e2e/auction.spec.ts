import { test, expect } from '@playwright/test';

/**
 * Auctions E2E coverage (#1894)
 *
 * Covers the dedicated Auctions pages:
 *  - /auctions list (live, ending soon, upcoming, ended)
 *  - /auctions/:id detail (current price, masked bid history, minimum next bid,
 *    server-time-offset countdown, anti-sniping extensions)
 *  - live bid updates (SSE or 5s polling fallback) and outbid toast
 *  - idempotent bid placement and 409 auction_closed handling
 */

test.describe('Auctions pages', () => {
  test('navbar exposes an Auctions link and /auctions lists auctions by status', async ({ page }) => {
    await page.goto('/');

    const auctionsLink = page.getByRole('link', { name: /auctions/i });
    await expect(auctionsLink).toBeVisible();
    await auctionsLink.click();

    await expect(page).toHaveURL(/\/auctions$/);

    // Sections for each auction lifecycle state.
    await expect(page.getByRole('heading', { name: /live/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /ending soon/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /upcoming/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /ended/i })).toBeVisible();
  });

  test('auction detail shows price, masked bid history, minimum next bid and countdown', async ({ page }) => {
    await page.goto('/auctions');

    const firstAuction = page.getByTestId('auction-card').first();
    await expect(firstAuction).toBeVisible();
    await firstAuction.click();

    await expect(page).toHaveURL(/\/auctions\/[^/]+$/);

    // Current price and minimum next bid.
    await expect(page.getByTestId('auction-current-price')).toBeVisible();
    await expect(page.getByTestId('auction-min-next-bid')).toBeVisible();

    // Countdown driven by server time offset (not client clock).
    await expect(page.getByTestId('auction-countdown')).toBeVisible();

    // Bid history masks bidder names.
    const bidHistory = page.getByTestId('auction-bid-history');
    await expect(bidHistory).toBeVisible();
    const bidderNames = bidHistory.getByTestId('bid-bidder-name');
    const count = await bidderNames.count();
    for (let i = 0; i < count; i += 1) {
      const text = (await bidderNames.nth(i).innerText()).trim();
      // Masked names should not expose a full raw identifier.
      expect(text).toMatch(/\*|•|masked/i);
    }
  });

  test('anti-sniping extension is reflected on the detail page', async ({ page }) => {
    await page.goto('/auctions');

    const firstAuction = page.getByTestId('auction-card').first();
    await expect(firstAuction).toBeVisible();
    await firstAuction.click();

    await expect(page).toHaveURL(/\/auctions\/[^/]+$/);

    // Anti-sniping indicator/extension notice (#1859).
    await expect(page.getByTestId('auction-anti-sniping')).toBeVisible();
  });

  test('placing a bid uses idempotency and updates live', async ({ page }) => {
    await page.goto('/auctions');

    const firstAuction = page.getByTestId('auction-card').first();
    await expect(firstAuction).toBeVisible();
    await firstAuction.click();

    await expect(page).toHaveURL(/\/auctions\/[^/]+$/);

    const bidInput = page.getByTestId('bid-amount-input');
    await expect(bidInput).toBeVisible();
    await bidInput.fill('100');

    const bidRequest = page.waitForRequest(
      (req) => req.method() === 'POST' && /\/auctions\/[^/]+\/bids/.test(req.url()),
    );
    await page.getByTestId('place-bid-button').click();

    const request = await bidRequest;
    // Idempotency key header/body must be present (#1891).
    const headers = request.headers();
    const hasIdempotencyHeader =
      'idempotency-key' in headers || 'x-idempotency-key' in headers;
    const body = request.postDataJSON?.() ?? {};
    const hasIdempotencyBody =
      typeof body.idempotencyKey === 'string' || typeof body.idempotency_key === 'string';
    expect(hasIdempotencyHeader || hasIdempotencyBody).toBeTruthy();

    // Live update: current price reflects the new bid (SSE or 5s polling fallback).
    await expect(page.getByTestId('auction-current-price')).toContainText('100', {
      timeout: 10_000,
    });
  });

  test('handles 409 auction_closed when placing a bid', async ({ page }) => {
    await page.route('**/auctions/*/bids', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'auction_closed' }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto('/auctions');

    const firstAuction = page.getByTestId('auction-card').first();
    await expect(firstAuction).toBeVisible();
    await firstAuction.click();

    await expect(page).toHaveURL(/\/auctions\/[^/]+$/);

    const bidInput = page.getByTestId('bid-amount-input');
    await expect(bidInput).toBeVisible();
    await bidInput.fill('100');
    await page.getByTestId('place-bid-button').click();

    // User-facing error for a closed auction.
    await expect(page.getByText(/auction.*closed|closed.*auction/i)).toBeVisible();
  });

  test('outbid user receives an in-app toast', async ({ page }) => {
    await page.goto('/auctions');

    const firstAuction = page.getByTestId('auction-card').first();
    await expect(firstAuction).toBeVisible();
    await firstAuction.click();

    await expect(page).toHaveURL(/\/auctions\/[^/]+$/);

    // Simulate a live outbid event delivered to the page.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('auction:outbid', {
          detail: { auctionId: 'test-auction', newPrice: 150 },
        }),
      );
    });

    await expect(page.getByText(/outbid/i)).toBeVisible({ timeout: 10_000 });
  });
});
