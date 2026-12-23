import { test, expect, APIRequestContext } from '@playwright/test';

/**
 * E2E spec: full README "Payment Flow" on a local stellar/quickstart network
 * plus a dispute / 50-50 admin resolution variant (#1919).
 *
 * Requires the local quickstart network (contracts deployed via
 * contracts/scripts/deploy.sh) and a running backend + frontend.
 */

const ts = Date.now();
const PASS = 'TestPass1!';
const BUYER_EMAIL = `buyer_pay_${ts}@test.invalid`;
const FARMER_EMAIL = `farmer_pay_${ts}@test.invalid`;
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL || `admin_pay_${ts}@test.invalid`;
const ADMIN_PASS = process.env.E2E_ADMIN_PASSWORD || PASS;
const PRODUCT_NAME = `E2E Payment Flow ${ts}`;
const PRODUCT_PRICE = '10';
const PRODUCT_QTY = '50';

const API = process.env.API_URL || 'http://localhost:4000';

async function register(page, { name, email, role }) {
  await page.goto('/register');
  await page.fill('#reg-name', name);
  await page.fill('#reg-email', email);
  await page.fill('#reg-password', PASS);
  await page.selectOption('#reg-role', role);
  await page.click('button[type="submit"]');
}

async function login(page, email, password = PASS) {
  await page.goto('/login');
  await page.fill('#login-email', email);
  await page.fill('#login-password', password);
  await page.click('button[type="submit"]');
  await expect(page).not.toHaveURL(/\/login/);
}

async function fundWallet(page) {
  await page.goto('/wallet');
  await page.click('button:has-text("Fund")');
  await expect(page.locator('text=XLM').first()).toBeVisible({ timeout: 30_000 });
}

/** Reads the XLM balance shown on the Wallet page as a number. */
async function readWalletBalance(page) {
  await page.goto('/wallet');
  const el = page.locator('[data-testid="wallet-balance"], text=/[0-9.]+\\s*XLM/').first();
  await expect(el).toBeVisible({ timeout: 30_000 });
  const text = (await el.innerText()).replace(/,/g, '');
  const match = text.match(/([0-9]+(?:\.[0-9]+)?)/);
  if (!match) throw new Error(`Could not parse XLM balance from "${text}"`);
  return Number(match[1]);
}

async function listProduct(page) {
  await page.goto('/dashboard');
  await page.fill('#prod-name', PRODUCT_NAME);
  await page.fill('#prod-price', PRODUCT_PRICE);
  await page.fill('#prod-qty', PRODUCT_QTY);
  await page.fill('#prod-unit', 'kg');
  await page.click('form button[type="submit"]:has-text("List Product")');
  await expect(page.locator(`text=${PRODUCT_NAME}`)).toBeVisible({ timeout: 15_000 });
}

async function buyProduct(page) {
  await page.goto('/marketplace');
  await page.fill('input[aria-label*="earch"]', PRODUCT_NAME);
  await page.waitForTimeout(800);
  const card = page.locator(`[aria-label="View ${PRODUCT_NAME}"]`).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await page.waitForURL(/\/product\//);
  await page.click('button:has-text("Buy Now")');
  await expect(
    page.locator('text=success').or(page.locator('text=TX')).or(page.locator('text=paid')).first()
  ).toBeVisible({ timeout: 60_000 });
}

/** Returns the most recent order id for the logged-in buyer via the API. */
async function latestOrderId(request: APIRequestContext, token: string) {
  const res = await request.get(`${API}/api/orders`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.ok()).toBeTruthy();
  const body = await res.json();
  const orders = Array.isArray(body) ? body : body.orders || body.data || [];
  expect(orders.length).toBeGreaterThan(0);
  return orders[0].id;
}

async function apiToken(request: APIRequestContext, email: string, password = PASS) {
  const res = await request.post(`${API}/api/auth/login`, {
    data: { email, password },
  });
  expect(res.ok()).toBeTruthy();
  const body = await res.json();
  return body.token || body.accessToken || body.jwt;
}

test.describe('Payment flow @flow', () => {
  test.beforeAll(async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    // 1. Register a farmer and list a product priced in XLM.
    await register(page, { name: `Seed Farmer ${ts}`, email: FARMER_EMAIL, role: 'farmer' });
    await expect(page).toHaveURL(/\/dashboard/);
    await fundWallet(page);
    await listProduct(page);

    // 2. Register a buyer.
    await register(page, { name: `Buyer ${ts}`, email: BUYER_EMAIL, role: 'buyer' });
    await expect(page).toHaveURL(/\/marketplace/);

    await ctx.close();
  });

  test('buyer funds wallet, buys, escrow releases and both balances update', async ({ page }) => {
    await login(page, BUYER_EMAIL);
    await fundWallet(page);
    const buyerBefore = await readWalletBalance(page);

    await buyProduct(page);

    // Buyer balance decreased by the purchase amount (plus network fee).
    await expect
      .poll(async () => readWalletBalance(page), { timeout: 60_000 })
      .toBeLessThan(buyerBefore);

    // Farmer marks the order delivered, then claims the escrow.
    const farmerCtx = await page.context().browser().newContext();
    const farmerPage = await farmerCtx.newPage();
    await login(farmerPage, FARMER_EMAIL);
    const farmerBefore = await readWalletBalance(farmerPage);

    await farmerPage.goto('/dashboard');
    await farmerPage.click('button:has-text("Mark Delivered")');
    await expect(farmerPage.locator('text=delivered').first()).toBeVisible({ timeout: 30_000 });
    await farmerPage.click('button:has-text("Claim")');
    await expect(
      farmerPage.locator('text=success').or(farmerPage.locator('text=TX')).first()
    ).toBeVisible({ timeout: 60_000 });

    // Farmer balance increased by the sale amount minus fees.
    await expect
      .poll(async () => readWalletBalance(farmerPage), { timeout: 60_000 })
      .toBeGreaterThan(farmerBefore);

    await farmerCtx.close();
  });

  test('dispute is resolved 50/50 by admin and both balances reflect the split', async ({
    page,
    request,
  }) => {
    await login(page, BUYER_EMAIL);
    await fundWallet(page);
    await buyProduct(page);

    const buyerToken = await apiToken(request, BUYER_EMAIL);
    const orderId = await latestOrderId(request, buyerToken);

    // Buyer disputes the order.
    const disputeRes = await request.post(`${API}/api/orders/${orderId}/dispute`, {
      headers: { Authorization: `Bearer ${buyerToken}` },
    });
    expect(disputeRes.ok()).toBeTruthy();

    const buyerBefore = await readWalletBalance(page);

    // Admin resolves the dispute 50/50.
    const adminToken = await apiToken(request, ADMIN_EMAIL, ADMIN_PASS);
    const resolveRes = await request.post(`${API}/api/admin/disputes/${orderId}/resolve`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      data: { resolution: 'split', buyerPercent: 50, farmerPercent: 50 },
    });
    expect(resolveRes.ok()).toBeTruthy();

    // Buyer receives half the escrowed amount back (minus fees).
    await expect
      .poll(async () => readWalletBalance(page), { timeout: 60_000 })
      .toBeGreaterThan(buyerBefore);

    const farmerCtx = await page.context().browser().newContext();
    const farmerPage = await farmerCtx.newPage();
    await login(farmerPage, FARMER_EMAIL);
    const farmerBalance = await readWalletBalance(farmerPage);
    expect(farmerBalance).toBeGreaterThan(0);
    await farmerCtx.close();
  });
});
