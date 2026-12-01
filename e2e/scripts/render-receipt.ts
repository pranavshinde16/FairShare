// Renders the test receipts in fixtures/receipts/ (HTML) to JPEG, as a phone photo would arrive
// after the app's resize: about 1,000 pixels wide, JPEG quality 85.
//   node --experimental-strip-types scripts/render-receipt.ts
import { chromium } from '@playwright/test';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../fixtures/receipts/', import.meta.url));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 392, height: 800 },
    deviceScaleFactor: 2.5,
  });
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.html'))) {
    await page.goto(`file://${dir}${file}`);
    const paper = page.locator('.paper');
    await paper.screenshot({
      path: `${dir}${file.replace(/\.html$/, '.jpg')}`,
      type: 'jpeg',
      quality: 85,
    });
    console.log(`rendered ${file.replace(/\.html$/, '.jpg')}`);
  }
} finally {
  await browser.close();
}
