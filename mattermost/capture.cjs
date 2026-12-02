const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { origin, password } = require('./seed.cjs');

async function main() {
  const destination = process.argv[2];
  if (!destination) throw new Error('Provide a destination PNG path');
  const browser = await chromium.launch({ channel: 'msedge' });
  try {
    const browserContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ru-RU' });
    const page = await browserContext.newPage();
    await page.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
    const login = page.locator('#input_loginId, input[name="loginId"], input[autocomplete="username"]').first();
    const browserMode = page.getByText('View in Browser', { exact: true });
    await login.or(browserMode).first().waitFor({ timeout: 15_000 });
    if (await browserMode.isVisible()) {
      const remember = page.locator('label.get-app__preference').filter({ hasText: 'Remember my preference' });
      if (await remember.count()) await remember.click({ timeout: 10_000 });
      await browserMode.click();
    }
    await login.fill('romanov_lab');
    await page.locator('input[type="password"]').first().fill(password());
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/v4/users/login') && response.status() === 200),
      page.locator('button[type="submit"]').first().click(),
    ]);
    await page.waitForURL(url => !url.pathname.startsWith('/login'));
    await page.goto(origin + '/romanov-devops-lab/channels/migration-test', { waitUntil: 'domcontentloaded' });
    const dismissWelcome = page.getByText(/^No thanks, I.ll figure it out myself$/i);
    try { await dismissWelcome.click({ timeout: 3500 }); }
    catch (error) { if (error.name !== 'TimeoutError') throw error; }
    const texts = [
      'Проверка исходного стека Mattermost.',
      'База данных MySQL успешно подключена.',
      'Подготовка к миграции на PostgreSQL.',
      'Это сообщение должно сохраниться после обновления.',
    ];
    for (const text of texts) {
      await page.getByText(text, { exact: true }).first().waitFor({ timeout: 25_000 });
    }
    await page.getByText('migration-check.txt', { exact: true }).first().waitFor({ timeout: 10_000 });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    await page.screenshot({ path: destination, animations: 'disabled' });
    console.log(`Captured ${texts.length} original messages and the attachment in Mattermost.`);
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
