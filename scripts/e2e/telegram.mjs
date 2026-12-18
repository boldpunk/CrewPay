// Сквозной тест мини-приложения Telegram (поддельный Telegram.WebApp, подписанный initData).
// Нужен запущенный сервер из сборки на :3099 с BOT_TOKEN=123:TEST и пустой базой:
//   npm run build && npm run build:server
//   DATABASE_URL=… PORT=3099 BOT_TOKEN=123:TEST ADMIN_EMAIL=admin@example.com node dist-server/index.mjs
//   node scripts/e2e/telegram.mjs        (снимки — в каталог из SP, по умолчанию /tmp)
import { execSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
const { chromium } = await import(execSync('npm root -g').toString().trim() + '/playwright/index.mjs');
const SP = process.env.SP ?? '/tmp', URL = 'http://localhost:3099/?app=tg';
// Аэропорт в мини-приложении выбирается в листе: поиск по коду и нажатие.
async function pickAirport(p, field, code) {
  await p.locator('#nf-' + field).click();
  await p.waitForSelector('.sheet-search');
  await p.fill('.sheet-search', code);
  await p.locator('.sheet [data-code="' + code + '"], .sheet [data-add="' + code + '"]').first().click();
  await p.waitForSelector('.sheet-overlay', { state: 'detached' });
}
function sign(token, user) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAE', user: JSON.stringify(user) });
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}
const initData = sign('123:TEST', { id: 777, username: 'crew_demo' });
const fakeTg = (initData) => {
  const log = (window.__tg = { main: null, back: 'hidden', haptics: [], mainClick: null });
  window.Telegram = { WebApp: {
    initData, colorScheme: 'dark', platform: 'ios',
    ready() {}, expand() {}, disableVerticalSwipes() {},
    MainButton: { setParams(p) { log.main = p; }, onClick(fn) { log.mainClick = fn; } },
    BackButton: { show() { log.back = 'shown'; }, hide() { log.back = 'hidden'; }, onClick() {} },
    HapticFeedback: { impactOccurred: (s) => log.haptics.push('impact:' + s), notificationOccurred: (t) => log.haptics.push(t), selectionChanged: () => log.haptics.push('tick') },
  } };
};
const b = await chromium.launch(); const errors = [];
async function ctx() {
  const c = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: false });
  await c.addInitScript(fakeTg, initData);
  const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message));
  return p;
}
// 1. Админ регистрируется на сайте (обычный браузер)
const web = await (await b.newContext()).newPage();
await web.goto('http://localhost:3099/'); await web.waitForSelector('#auth-form');
await web.locator('[data-auth=register]').click(); await web.waitForSelector('#pow-status[data-state=done]');
await web.fill('#a-email', 'admin@example.com'); await web.fill('#a-password', 'Admin-pass-2026'); await web.check('#a-accept');
await web.click('#auth-form [type=submit]'); await web.waitForSelector('.tabbar, .nav-desktop', { timeout: 20000 });

// 2. Первое открытие мини-приложения: вход паролем → Telegram привязывается
let p = await ctx();
await p.goto(URL); await p.waitForSelector('#auth-form');
console.log('mini app, not linked: topbar hidden =', await p.locator('.topbar').isHidden(), '| body.tg =', await p.evaluate(() => document.body.classList.contains('tg')));
await p.fill('#a-email', 'admin@example.com'); await p.fill('#a-password', 'Admin-pass-2026');
await p.click('#auth-form [type=submit]');
await p.waitForSelector('#nf-form', { timeout: 20000 });
console.log('after login → view flights, MainButton:', JSON.stringify(await p.evaluate(() => window.__tg.main)));

// 3. Новый рейс: аэропорты, время свайпом и кнопками, «Добавить» снизу
await pickAirport(p, 'from', 'TAS'); await pickAirport(p, 'to', 'KUF');
console.log('MainButton text:', await p.evaluate(() => window.__tg.main.text));
const box = await p.locator('[data-swipe=block] .nf-label').boundingBox();
await p.mouse.move(box.x + 10, box.y + 8); await p.mouse.down();
for (let i = 1; i <= 12; i++) await p.mouse.move(box.x + 10 + i * 20, box.y + 8);
await p.mouse.up();
console.log('block after swipe +240px:', await p.inputValue('#nf-block'));
for (let i = 0; i < 4; i++) await p.click('[data-step="5"][data-for=block]');
await p.click('[data-step="-5"][data-for=night]');
console.log('block after +4×5:', await p.inputValue('#nf-block'), '| night (не меньше 0):', JSON.stringify(await p.inputValue('#nf-night')));
await p.fill('#nf-night', '1:10'); await p.fill('#nf-duty', '4:40');
await p.evaluate(() => window.__tg.mainClick());
await p.waitForSelector('li.flight');
console.log('flights:', await p.locator('li.flight').count(), '| haptics:', await p.evaluate(() => window.__tg.haptics.join(',')).then((s) => s.split(',').filter((x) => x !== 'tick').join(',')), '| ticks:', await p.evaluate(() => window.__tg.haptics.filter((x) => x === 'tick').length));
console.log('next draft (обратный):', await p.inputValue('#nf-from'), '→', await p.inputValue('#nf-to'), '| MainButton:', await p.evaluate(() => window.__tg.main.text));
await p.screenshot({ path: `${SP}/tg-1-added.png`, fullPage: true });

// 4. Недавние маршруты — одно нажатие
await p.fill('#nf-block', '');
await p.click('[data-qr="TAS-KUF"]');
console.log('chip TAS-KUF →', await p.inputValue('#nf-from'), await p.inputValue('#nf-to'), await p.inputValue('#nf-block'), await p.inputValue('#nf-night'), await p.inputValue('#nf-duty'));
await p.click('[data-day]');
await p.evaluate(() => window.__tg.mainClick());
await p.waitForFunction(() => document.querySelectorAll('li.flight').length === 2);

// 5. Свайп влево — удалить, «Вернуть»
await p.locator('li.flight').first().scrollIntoViewIfNeeded();
const li = await p.locator('li.flight').first().boundingBox();
const startX = li.x + li.width - 40, y = li.y + 4; // край карточки, не поле и не кнопка
console.log('target at start:', await p.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className, [startX, y]));
await p.mouse.move(startX, y); await p.mouse.down();
for (let i = 1; i <= 15; i++) await p.mouse.move(startX - i * 20, y);
await p.mouse.up();
await p.waitForFunction(() => document.querySelectorAll('li.flight').length === 1, null, { timeout: 5000 });
console.log('after swipe-delete:', await p.locator('li.flight').count(), '| toast:', await p.locator('#toast').innerText());
await p.screenshot({ path: `${SP}/tg-2-undo.png` });
await p.click('.toast-undo');
await p.waitForFunction(() => document.querySelectorAll('li.flight').length === 2);
console.log('after undo:', await p.locator('li.flight').count());

// 6. Повторное открытие — без пароля
await p.waitForTimeout(2000); // автосохранение рейсов в аккаунт
const p2 = await ctx();
await p2.goto(URL); await p2.waitForSelector('#nf-form', { timeout: 20000 });
console.log('reopen without password → flights:', await p2.locator('li.flight').count(), '| auth form:', await p2.locator('#auth-form').count());
// В мини-приложении только быстрый ввод: без вкладок сайта, кнопка «Добавить рейс» внизу.
console.log('site tabbar visible:', await p2.locator('.tabbar').isVisible(), '| MainButton visible', await p2.evaluate(() => window.__tg.main.is_visible), '| sky:', await p2.locator('.sky-month').count());
console.log('errors:', errors);
await b.close();
