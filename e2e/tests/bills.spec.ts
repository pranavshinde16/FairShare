import AxeBuilder from '@axe-core/playwright';
import { CreateReceiptResponse, Group, InviteCreated, Transaction } from '@fairshare/contracts';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BASE_URL } from '../playwright.config';
import { expect, guard, newEmail, signIn, test } from './fixtures';

// Bills on expenses (docs/plans/bill-upload.md), through the real bucket: the e2e server keeps them
// on the local SeaweedFS (scripts/start-server.ts). Attach on a new expense, see it as another
// member, replace it with a PDF, remove it; and the two rules that delete bills for good.

const PHOTO = new URL('../fixtures/receipts/thalassa.jpg', import.meta.url).pathname;
// The server checks a PDF by its signature; this is enough of one.
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n');

/** Calls the API as `page`'s signed-in person does (same cookies, the app's Origin). */
const api = (page: Page) => {
  const headers = { Origin: BASE_URL };
  return {
    async createGroup(name: string, members: string[] = []) {
      const res = await page.request.post('/api/v1/groups', {
        headers,
        data: {
          id: randomUUID(),
          name,
          currency: 'INR',
          members: members.map((n) => ({ name: n })),
        },
      });
      expect(res.status()).toBe(201);
      return Group.parse(await res.json());
    },
    async inviteToken(groupId: string) {
      const res = await page.request.post(`/api/v1/groups/${groupId}/invites`, {
        headers,
        data: {},
      });
      expect(res.status()).toBe(201);
      return InviteCreated.parse(await res.json())
        .url.split('/')
        .pop()!;
    },
    async accept(token: string) {
      const res = await page.request.post(`/api/v1/invites/${token}/accept`, { headers, data: {} });
      expect(res.status()).toBe(200);
    },
    /** A bill uploaded as the browser does: started on the API, then PUT to the bucket. */
    async bill(groupId: string) {
      const id = randomUUID();
      const body = readFileSync(PHOTO);
      const res = await page.request.post(`/api/v1/groups/${groupId}/receipts`, {
        headers,
        data: { id, contentType: 'image/jpeg', byteLength: body.length },
      });
      expect(res.status()).toBe(201);
      const { upload } = CreateReceiptResponse.parse(await res.json());
      const put = await fetch(upload!.url, { method: 'PUT', headers: upload!.headers, body });
      expect(put.status).toBe(200);
      return id;
    },
    async expense(groupId: string, payer: string, participants: string[], receiptId: string) {
      const res = await page.request.post(`/api/v1/groups/${groupId}/expenses`, {
        headers,
        data: {
          id: randomUUID(),
          description: 'Hotel',
          amount: 100_000,
          currency: 'INR',
          occurredOn: '2026-11-10',
          payers: [{ userId: payer, amount: 100_000 }],
          split: { method: 'equal', participants },
          receiptId,
        },
      });
      expect(res.status()).toBe(201);
      return Transaction.parse(await res.json());
    },
  };
};

/** Signed in once Home shows; only then does the API see the session cookie. */
async function start(page: Page, name: string) {
  await page.goto('/');
  await signIn(page, newEmail(name));
  await expect(page.getByRole('heading', { level: 1, name: /^(Groups|Home)$/ })).toBeVisible();
}

/** No WCAG 2.1 A/AA violations on what's on screen now. */
async function axe(page: Page, screen: string) {
  await page.waitForTimeout(300);
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    screen,
  ).toEqual([]);
}

/** Whether an <img> has loaded a real picture. */
const loaded = (img: ReturnType<Page['locator']>) =>
  expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);

test('attaches a bill that the whole group can see, then replaces and removes it', async ({
  page,
  browser,
}, testInfo) => {
  await start(page, 'asha');
  const group = await api(page).createGroup('Goa Trip');
  const token = await api(page).inviteToken(group.id);

  // Bilal, in his own browser, joins the group.
  const bilalContext = await browser.newContext({ ...testInfo.project.use });
  const bilalPage = await bilalContext.newPage();
  const bilalErrors = await guard(bilalPage);
  await start(bilalPage, 'bilal');
  await api(bilalPage).accept(token);

  // Asha adds dinner with a photo of the bill: it uploads at once, then Save sends it.
  await page.goto(`/groups/${group.id}`);
  await page.getByRole('button', { name: 'Add expense' }).first().click();
  const form = page.getByRole('dialog', { name: 'Add expense' });
  await form.getByLabel('Amount').fill('3107');
  await form.getByLabel('Description').fill('Thalassa');
  await form.getByLabel('Bill: a photo or a PDF').setInputFiles(PHOTO);
  await expect(form.getByText(/· Uploaded$/)).toBeVisible();
  await loaded(form.getByRole('region', { name: 'Bill' }).locator('img'));
  await axe(page, 'add expense with a bill');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText('Added ‘Thalassa’ · ₹3,107.00')).toBeVisible();

  const row = page.getByRole('link', { name: /Thalassa/ });
  await expect(row).toContainText('has a bill');
  await row.click();
  await expect(page.getByRole('heading', { name: 'Thalassa' })).toBeVisible();
  const expenseUrl = new URL(page.url()).pathname;
  const photoUrl = await page
    .getByRole('region', { name: 'Bill' })
    .locator('img')
    .getAttribute('src');

  // Bilal sees it on the expense, and full size.
  await bilalPage.goto(expenseUrl);
  const bill = bilalPage.getByRole('region', { name: 'Bill' });
  await loaded(bill.locator('img'));
  await axe(bilalPage, 'expense with a bill');
  await bill.getByRole('button', { name: 'Bill for Thalassa. Open it full size.' }).click();
  const viewer = bilalPage.getByRole('dialog', { name: 'Bill' });
  await loaded(viewer.getByRole('img', { name: 'Bill for Thalassa' }));
  await bilalPage.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  const served = await bilalPage.request.get(photoUrl!);
  expect(served.status()).toBe(200);
  expect(served.headers()['content-type']).toBe('image/jpeg');

  // Asha replaces the photo with a PDF.
  await page.getByRole('link', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit expense' });
  await expect(edit.getByRole('region', { name: 'Bill' })).toContainText('Photo of the bill');
  await edit.getByLabel('Bill: a photo or a PDF').setInputFiles({
    name: 'Thalassa invoice.pdf',
    mimeType: 'application/pdf',
    buffer: PDF,
  });
  await expect(edit.getByText(/· Uploaded$/)).toBeVisible();
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByRole('region', { name: 'Bill' })).toContainText('Thalassa invoice.pdf');
  await expect(page.getByText('Bill replaced').filter({ visible: true })).toBeVisible();
  const pdfUrl = await page.getByRole('link', { name: 'Open PDF' }).getAttribute('href');
  const pdf = await bilalPage.request.get(pdfUrl!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toBe('application/pdf');
  // The replaced photo is gone for good.
  expect((await bilalPage.request.get(photoUrl!)).status()).toBe(404);

  // And removes it.
  await page.getByRole('link', { name: 'Edit' }).click();
  await edit.getByRole('region', { name: 'Bill' }).getByRole('button', { name: 'Remove' }).click();
  await expect(edit.getByRole('button', { name: /Attach bill/ })).toBeVisible();
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByText('Bill removed').filter({ visible: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Bill' })).toHaveCount(0);
  expect((await bilalPage.request.get(pdfUrl!)).status()).toBe(404);

  expect(bilalErrors, 'Bilal’s console errors').toEqual([]);
  await bilalContext.close();
});

test('a bill is deleted with its expense, and when everyone settles up', async ({ page }) => {
  await start(page, 'chitra');
  const group = await api(page).createGroup('Flat', ['Rahul']);
  const [me, rahul] = group.members.map((m) => m.user.id) as [string, string];

  // Deleting the expense deletes its bill; the page says why it's gone.
  const deleted = await api(page).expense(
    group.id,
    me,
    [me, rahul],
    await api(page).bill(group.id),
  );
  await page.goto(`/transactions/${deleted.id}`);
  await loaded(page.getByRole('region', { name: 'Bill' }).locator('img'));
  await page.getByRole('button', { name: 'Delete' }).click();
  await page
    .getByRole('dialog', { name: 'Delete ‘Hotel’?' })
    .getByRole('button', { name: 'Delete' })
    .click();
  await expect(page).toHaveURL(new RegExp(`/groups/${group.id}`));
  await page.goto(`/transactions/${deleted.id}`);
  await expect(page.getByRole('region', { name: 'Bill' })).toHaveText(
    'BillThis bill was deleted with the expense.',
  );
  expect((await page.request.get(`/api/v1/receipts/${deleted.receipt!.id}/file`)).status()).toBe(
    404,
  );

  // Rahul pays his half of another: everyone is settled, so the group's bills go.
  const kept = await api(page).expense(group.id, me, [me, rahul], await api(page).bill(group.id));
  const paid = await page.request.post(`/api/v1/groups/${group.id}/settlements`, {
    headers: { Origin: BASE_URL },
    data: {
      id: randomUUID(),
      fromUserId: rahul,
      toUserId: me,
      amount: 50_000,
      currency: 'INR',
      occurredOn: '2026-11-11',
      method: 'upi',
    },
  });
  expect(paid.status()).toBe(201);
  await page.goto(`/transactions/${kept.id}`);
  await expect(page.getByRole('region', { name: 'Bill' })).toHaveText(
    'BillThis bill was deleted when everyone settled up.',
  );
  await page.goto(`/groups/${group.id}`);
  await expect(page.getByRole('link', { name: /Hotel/ })).not.toContainText('has a bill');
});
