// The smoke test: the built site opened in a real browser. Does the game load, draw the scene behind
// the menu, and launch? Everything else in tests/ runs without a page, so nothing there would notice a
// build that comes up black. CI runs it on every push (.github/workflows/check.yml).
//
//   npm run build && npm run smoke [-- --shots=folder]
//
// It wants Chrome (CHROME_PATH names one in an unusual place). There is no graphics card on CI: the
// browser draws in software, slowly, so the picture is small and at its plainest.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Page, chromium } from 'playwright-core';
import sharp from 'sharp';
import { preview } from 'vite';

const shots = process.argv.find((a) => a.startsWith('--shots='))?.split('=')[1];
if (shots) mkdirSync(shots, { recursive: true });
const t0 = Date.now();
const say = (what: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s  ${what}`);

const server = await preview({ build: { outDir: process.env.SMOKE_DIST ?? 'dist' }, preview: { port: Number(process.env.PORT) || 5177, host: '127.0.0.1' }, logLevel: 'error' });
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});

/** The scene alone, without the menus over it: how much its brightness varies, and how many colours it has. */
async function picture(page: Page, name: string): Promise<{ spread: number; colours: number }> {
  const style = await page.addStyleTag({ content: 'body > :not(#view) { opacity: 0 !important; } body::after { display: none; }' });
  const png = await page.screenshot({ timeout: 90_000 });
  await style.evaluate((s) => (s as Element).remove());
  if (shots) await sharp(png).toFile(join(shots, `${name}.png`));
  const { data } = await sharp(png).removeAlpha().resize(96, 60, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const grey: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < data.length; i += 3) {
    grey.push((data[i] + data[i + 1] + data[i + 2]) / 3);
    seen.add(((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4));
  }
  const mean = grey.reduce((a, b) => a + b, 0) / grey.length;
  return { spread: Math.sqrt(grey.reduce((a, g) => a + (g - mean) ** 2, 0) / grey.length), colours: seen.size };
}

async function drawn(page: Page, name: string): Promise<void> {
  const p = await picture(page, name);
  say(`${name}: brightness varies by ${p.spread.toFixed(1)}, ${p.colours} colours`);
  if (p.spread < 6 || p.colours < 12) throw new Error(`${name}: nothing much is drawn (a blank or one-colour picture)`);
}

let page: Page | null = null;
const wrong: string[] = [];
/** Fails at the first thing that goes wrong on the page, rather than waiting for what will never come. */
let fail: (e: Error) => void;
const failed = new Promise<never>((_, no) => (fail = no));
failed.catch(() => {});
const note = (what: string) => {
  wrong.push(what);
  // (A moment for what follows from it to be noted too.)
  setTimeout(() => fail(new Error('the page had errors')), 500);
};

async function play(page: Page): Promise<void> {
  page.setDefaultTimeout(90_000);
  page.on('pageerror', (e) => note(`error on the page: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 400 && /\/(assets|models)\//.test(r.url())) note(`not in the build: ${new URL(r.url()).pathname}`);
  });
  page.on('console', (m) => {
    // (The tiles aren't in the build: those files not being there is expected, and the game says so itself.)
    if (m.type() === 'error' && !/Failed to load resource|terrain|globe|net::ERR/i.test(m.text())) note(`logged as an error: ${m.text()}`);
  });
  await page.addInitScript(() => localStorage.setItem('starship-sim.settings', JSON.stringify({ detail: 'low', renderScale: 0.5, clouds: false, muted: true, motion: 'reduced' })));
  await page.goto(server.resolvedUrls!.local[0]);
  // (Software drawing: the game asks first.)
  await page.locator('.cp-go').click();
  await page.locator('.mn-nav [data-guided]').waitFor();
  await page.waitForFunction(() => {
    const l = document.querySelector('#loading');
    return !l || getComputedStyle(l).opacity === '0';
  });
  say('the main menu is up');
  await drawn(page, 'menu');

  await page.locator('.mn-nav [data-guided]').click();
  await page.locator('#guide:not(.hidden)').waitFor();
  await page.waitForFunction(() => !document.querySelector('#preparing.on'));
  say('on the pad');
  await drawn(page, 'pad');

  await page.keyboard.press('Space');
  await page.waitForFunction(() => /Liftoff/.test(document.querySelector('#log')?.textContent ?? ''));
  say('liftoff');
  // (Flying: the altitude goes up.)
  await page.waitForFunction(() => {
    const g = [...document.querySelectorAll('.wc-gauge')].find((x) => /ALTITUDE/.test(x.textContent ?? ''));
    return parseFloat(g?.querySelector('.wc-gvalue')?.textContent ?? '0') > 0.2;
  });
  await drawn(page, 'flight');
}

try {
  page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  await Promise.race([play(page), failed]);
  if (wrong.length) throw new Error('the page had errors');
  say('all well');
} catch (e) {
  process.exitCode = 1;
  console.error(`\nSmoke test failed: ${(e as Error).message}`);
  for (const w of wrong) console.error(`  ${w}`);
  if (shots && page) await page.screenshot({ path: join(shots, 'failed.png'), timeout: 30_000 }).catch(() => {});
} finally {
  await browser.close();
  await server.close();
}
