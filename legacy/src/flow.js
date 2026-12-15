import readline from 'node:readline';
import { sleep } from './config.js';
import { render, renderDeep } from './template.js';
import { screenshot, saveStatePath } from './browser.js';
import { waitSignal } from './db.js';

const EMAIL_SELECTORS = [
  'input[type="email"]',
  'input[name="email" i]',
  'input[name*="email" i]',
  'input[autocomplete="email" i]',
  'input[placeholder*="mail" i]',
  'input[placeholder*="email" i]',
  'input[id*="email" i]',
];

const PASSWORD_SELECTORS = [
  'input[type="password"]',
  'input[name*="password" i]',
  'input[autocomplete="new-password" i]',
  'input[autocomplete="current-password" i]',
];

const CODE_SELECTORS = [
  'input[autocomplete="one-time-code" i]',
  'input[name*="code" i]',
  'input[name*="otp" i]',
  'input[id*="code" i]',
  'input[id*="otp" i]',
  'input[inputmode="numeric" i]',
  'input[maxlength="6" i]',
  'input[maxlength="4" i]',
  'input[placeholder*="code" i]',
  'input[placeholder*="kode" i]',
];

function firstVisibleLocator(page, selectors, { timeout = 15_000 } = {}) {
  const list = Array.isArray(selectors) ? selectors : [selectors];
  return page
    .locator(list.join(', '))
    .filter({ visible: true })
    .first()
    .waitFor({ state: 'visible', timeout })
    .then(() => page.locator(list.join(', ')).filter({ visible: true }).first());
}

async function setInputValue(page, locator, value) {
  await locator.click({ timeout: 10_000 }).catch(() => {});
  await locator.fill('');
  await locator.type(String(value), { delay: 15 }).catch(async () => {
    await locator.fill(String(value));
  });
}

async function askEnter(message) {
  if (!process.stdin.isTTY) return;
  process.stdout.write(`\n${message}\n> tekan ENTER kalau sudah selesai... `);
  await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('', () => {
      rl.close();
      resolve();
    });
  });
}

/**
 * Jalankan satu provider flow.
 * ctx: { account, provider, vars, runId, log, waitEmail, watch }
 */
export async function runFlow(page, context, steps, ctx) {
  for (const rawStep of steps) {
    const step = renderDeep(rawStep, ctx.vars);
    const action = step.action;
    try {
      await runStep(page, context, step, ctx);
    } catch (error) {
      if (step.optional) {
        ctx.log(`lewati step opsional "${action}": ${error.message}`);
        continue;
      }
      ctx.log(`GAGAL step "${action}" (${step.selector ?? step.url ?? step.text ?? ''}): ${error.message}`);
      throw error;
    }
  }
}

async function runStep(page, context, step, ctx) {
  switch (step.action) {
    case 'goto': {
      ctx.log(`goto ${step.url}`);
      await page.goto(step.url, {
        waitUntil: step.waitUntil ?? 'domcontentloaded',
        timeout: step.timeoutMs ?? 45_000,
      });
      await sleep(step.settleMs ?? 1_200);
      return;
    }
    case 'gotoEmailLink': {
      if (!ctx.vars.link) throw new Error('tidak ada link verifikasi dari email');
      ctx.log(`goto link email ${ctx.vars.link.slice(0, 90)}`);
      await page.goto(ctx.vars.link, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await sleep(step.settleMs ?? 1_500);
      return;
    }
    case 'fill': {
      const selector = step.selector ?? step.field;
      const locator = await firstVisibleLocator(page, selector);
      await setInputValue(page, locator, step.value ?? '');
      ctx.log(`fill ${selector}`);
      return;
    }
    case 'fillEmail': {
      const locator = await firstVisibleLocator(page, step.selectors ?? EMAIL_SELECTORS);
      await setInputValue(page, locator, ctx.vars.email);
      ctx.log(`fill email -> ${ctx.vars.email}`);
      return;
    }
    case 'fillPassword': {
      const locator = await firstVisibleLocator(page, step.selectors ?? PASSWORD_SELECTORS);
      await setInputValue(page, locator, step.value ?? ctx.vars.password);
      ctx.log('fill password');
      return;
    }
    case 'fillCode': {
      const code = step.value ?? ctx.vars.code;
      if (!code) throw new Error('kode OTP belum ada');
      const locator = await firstVisibleLocator(page, step.selectors ?? CODE_SELECTORS, {
        timeout: step.timeoutMs ?? 20_000,
      });
      await setInputValue(page, locator, code);
      ctx.log(`fill code -> ${code}`);
      return;
    }
    case 'click': {
      const locator = await firstVisibleLocator(page, step.selector);
      await locator.click({ timeout: step.timeoutMs ?? 15_000 });
      ctx.log(`click ${step.selector}`);
      await sleep(step.settleMs ?? 900);
      return;
    }
    case 'clickText': {
      const locator = page.getByText(step.text, { exact: step.exact ?? false }).first();
      await locator.waitFor({ state: 'visible', timeout: step.timeoutMs ?? 15_000 });
      await locator.click();
      ctx.log(`clickText "${step.text}"`);
      await sleep(step.settleMs ?? 900);
      return;
    }
    case 'clickRole': {
      const locator = page.getByRole(step.role ?? 'button', { name: step.name }).first();
      await locator.waitFor({ state: 'visible', timeout: step.timeoutMs ?? 15_000 });
      await locator.click();
      ctx.log(`clickRole ${step.role ?? 'button'} "${step.name}"`);
      await sleep(step.settleMs ?? 900);
      return;
    }
    case 'press': {
      if (step.selector) {
        const locator = await firstVisibleLocator(page, step.selector);
        await locator.press(step.key);
      } else {
        await page.keyboard.press(step.key);
      }
      ctx.log(`press ${step.key}`);
      return;
    }
    case 'select': {
      const locator = await firstVisibleLocator(page, step.selector);
      await locator.selectOption(step.value);
      ctx.log(`select ${step.value}`);
      return;
    }
    case 'waitFor': {
      ctx.log(`waitFor ${step.selector}`);
      await page.locator(step.selector).first().waitFor({
        state: step.state ?? 'visible',
        timeout: step.timeoutMs ?? 30_000,
      });
      return;
    }
    case 'waitUrl': {
      ctx.log(`waitUrl ${step.pattern}`);
      await page.waitForURL(
        new RegExp(step.pattern),
        { timeout: step.timeoutMs ?? 45_000 },
      );
      return;
    }
    case 'sleep': {
      await sleep(step.ms ?? 1_000);
      return;
    }
    case 'waitEmail': {
      ctx.log('menunggu email verifikasi...');
      const mail = await ctx.waitEmail({
        preferLink: step.preferLink ?? false,
        timeoutMs: step.timeoutMs ?? 180_000,
      });
      if (!mail) throw new Error('email verifikasi tidak datang');
      ctx.vars.code = mail.code ?? ctx.vars.code;
      ctx.vars.link = mail.link ?? ctx.vars.link;
      ctx.vars.lastSubject = mail.subject;
      ctx.log(`email masuk: "${mail.subject}" code=${mail.code ?? '-'} link=${mail.link ? 'ada' : '-'}`);
      return;
    }
    case 'handoff': {
      const message =
        step.message ??
        'Ada langkah manual (captcha / persetujuan / konfirmasi 2FA). Selesaikan di browser yang terbuka.';
      ctx.log(`HANDOFF: ${message}`);
      if (ctx.watch) await askEnter(message);
      else {
        process.stdout.write(`\n[HANDOFF] ${message}\nUntuk lanjut: npm run resume -- ${ctx.runId}\n`);
        const signal = await waitSignal(`resume:${ctx.runId}`, step.timeoutMs ?? 15 * 60_000);
        if (!signal) throw new Error('handoff timeout / tidak ada sinyal resume');
      }
      await sleep(step.settleMs ?? 1_000);
      return;
    }
    case 'eval': {
      const value = await page.evaluate(step.expression);
      if (step.saveAs) ctx.vars[step.saveAs] = value;
      ctx.log(`eval ${step.saveAs ?? ''} -> ${String(value).slice(0, 80)}`);
      return;
    }
    case 'assertUrl': {
      if (!page.url().includes(step.contains)) {
        throw new Error(`URL ${page.url()} tidak mengandung "${step.contains}"`);
      }
      return;
    }
    case 'assertText': {
      const locator = page.getByText(step.text, { exact: false }).first();
      await locator.waitFor({ state: 'visible', timeout: step.timeoutMs ?? 15_000 });
      ctx.log(`assertText ok: "${step.text}"`);
      return;
    }
    case 'returnWhenText': {
      return;
    }
    case 'screenshot': {
      const file = await screenshot(page, ctx.account.id, step.label ?? 'step');
      ctx.log(`screenshot ${file ?? 'gagal'}`);
      return;
    }
    case 'capture': {
      const statePath = saveStatePath(ctx.account.id);
      await context.storageState({ path: statePath });
      ctx.account.sessionPath = statePath;
      ctx.log(`storage state disimpan ${statePath}`);
      if (step.localStorageKeys?.length) {
        const values = await page.evaluate(
          (keys) => Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])),
          step.localStorageKeys,
        );
        ctx.log(`localStorage: ${JSON.stringify(values).slice(0, 160)}`);
        for (const [key, value] of Object.entries(values)) {
          if (value) ctx.vars[`ls_${key}`] = value;
        }
      }
      return;
    }
    case 'log': {
      ctx.log(step.message ?? '');
      return;
    }
    case 'ifVar': {
      const current = ctx.vars[step.var];
      const match = step.equals === undefined ? Boolean(current) : String(current) === String(step.equals);
      if (match) await runFlow(page, context, step.then ?? [], ctx);
      else await runFlow(page, context, step.else ?? [], ctx);
      return;
    }
    default:
      ctx.log(`aksi tidak dikenal: ${step.action}`);
  }
}

export const selectors = {
  email: EMAIL_SELECTORS,
  password: PASSWORD_SELECTORS,
  code: CODE_SELECTORS,
};
