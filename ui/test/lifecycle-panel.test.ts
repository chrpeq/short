// Rendered browser regression for the entry-lifecycle panel.
//
// The pure availability rule and the HTTP payloads are covered by the core
// suite. What can only be proven in a real browser is the STATE TRANSITION the
// panel performs after a rejection: an action that was legitimately offered at
// read time, refused at write time because another surface changed the world,
// must stop being offered *immediately* — including when the follow-up detail
// re-fetch is slow or fails outright. A correction that depends on a second
// request is not a correction; it is a race with a nicer name.
//
// Runs against a throwaway core on its own DB/port. Never touches the live one.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chromium, type Browser, type Page } from 'playwright';

const APP = join(import.meta.dirname, '..', '..');
const PORT = 47993;
const URL_BASE = `http://127.0.0.1:${PORT}`;
// The scratch helper imports no core module; the core here runs only as a
// child process with the SHORT_* locations below in its environment.
const { createScratchRoot, removeScratchRoot } = await import(join(APP, 'dist', 'fixture', 'scratch.js'));
const scratch: string = createScratchRoot('short-ui-');
const env = {
  ...process.env,
  SHORT_DB: join(scratch, 'ui.db'),
  SHORT_STATE_DIR: scratch,
  SHORT_LOCAL_HOSTNAMES: 'devbox',
  SHORT_PORT: String(PORT),
  SHORT_URL: URL_BASE,
  SHORT_VIEW_DIR: join(scratch, 'view'),
};

let core: ChildProcess;
let browser: Browser;

const api = async (path: string, init?: RequestInit) => {
  const res = await fetch(`${URL_BASE}${path}`, init);
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const write = (path: string, body: unknown) => api(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

before(async () => {
  spawnSync(process.execPath, [join(APP, 'dist', 'core', 'seed.js')], { env, stdio: 'ignore' });
  core = spawn(process.execPath, [join(APP, 'dist', 'core', 'server.js')], { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${URL_BASE}/api/health`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  // The bundled Chromium that `playwright install chromium` provides — no
  // dependency on a separately installed Google Chrome.
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  core?.kill();
  removeScratchRoot(scratch, 'scratch browser evidence');
});

/** Take the registry to a state where `code` is a retired premium entry and
 * exactly one premium slot is free, so Restore is genuinely offered. */
async function retiredPremiumWithFreeSlot(code: string): Promise<void> {
  await write(`/api/entry/${code}/lifecycle`, {
    action: 'retire', reason: 'ui regression setup', approved_by: 'test', confirm: code,
  });
  const { body } = await api(`/api/entry/${code}`);
  assert.ok((body as { lifecycle: { available: string[] } }).lifecycle.available.includes('restore'),
    `${code} must genuinely offer restore before the race is staged`);
}

type RegistryRow = { code: string; tier: string; status: string; standalone_only: number };
const registry = async (): Promise<RegistryRow[]> => (await api('/api/registry')).body as RegistryRow[];
const premiumUsed = async (): Promise<number> => ((await api('/api/stat')).body as { premiumUsed: number }).premiumUsed;

/** Take EVERY remaining premium slot from another surface, as the CLI or MCP
 * would, so a loaded panel's snapshot goes stale without it knowing. Restores
 * already-retired premium codes first, then mints new ones on free letters. */
async function fillPremiumSlots(except: string): Promise<void> {
  const rows = await registry();
  const spare = rows.filter((r) => r.tier === 'premium' && r.standalone_only === 1
    && r.status === 'retired' && r.code !== except);
  for (const r of spare) {
    if (await premiumUsed() >= 15) return;
    await write(`/api/entry/${r.code}/lifecycle`, {
      action: 'restore', reason: 'another surface reclaims a premium slot', approved_by: 'other-surface', confirm: r.code,
    });
  }
  for (const c of 'abjlotvyz'.split('')) {
    if (await premiumUsed() >= 15) return;
    const conflicts = (await api(`/api/conflict?code=${c}`)).body as unknown[];
    if (conflicts.length) {
      await write(`/api/entry/${c}/lifecycle`, {
        action: 'delete', reason: 'free the code so the slot can be taken', approved_by: 'other-surface', confirm: c,
      });
    }
    await write('/api/entry', {
      code: c, expansion: `slot filler ${c}`, type: 'expansion', standaloneOnly: true,
      reason: 'another surface takes a premium slot', approved_by: 'other-surface',
    });
  }
  assert.equal(await premiumUsed(), 15, 'the premium cap must actually be full for this race');
}

/** Release exactly one premium slot, so `code` genuinely offers Restore again. */
async function freeOnePremiumSlot(except: string): Promise<void> {
  const rows = await registry();
  const victim = rows.find((r) => r.tier === 'premium' && r.standalone_only === 1
    && r.status === 'active' && r.code !== except);
  assert.ok(victim, 'a premium slot holder must exist to release');
  await write(`/api/entry/${victim!.code}/lifecycle`, {
    action: 'retire', reason: 'release a slot for the next scenario', approved_by: 'other-surface', confirm: victim!.code,
  });
}

async function openPanel(page: Page, code: string): Promise<void> {
  await page.goto(URL_BASE);
  await page.click(`tr[aria-label="Open entry ${code}"]`);
  await page.waitForSelector('section.manage');
}

const restoreButton = (page: Page) => page.locator('section.manage button', { hasText: /^Restore$/ });

async function submitStaleRestore(page: Page, code: string): Promise<void> {
  await restoreButton(page).click();
  await page.fill('#lifecycle-reason', 'stale submit');
  await page.fill('#lifecycle-confirm', code);
  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForSelector('.manage-form [role="alert"], section.manage .note.warn');
}

test('rejected Restore disappears immediately even when the detail re-fetch NEVER completes', async () => {
  const code = 'd';
  await retiredPremiumWithFreeSlot(code);
  const page = await browser.newPage();
  await openPanel(page, code);
  await assert.doesNotReject(restoreButton(page).waitFor({ state: 'visible', timeout: 4000 }));

  // Another surface takes the last slot after this page loaded its snapshot.
  await fillPremiumSlots(code);

  // Hang every subsequent entry re-fetch: the panel must correct itself from
  // the rejection alone, with no help from a follow-up request.
  await page.route(`**/api/entry/${code}`, () => { /* never fulfilled */ });

  await submitStaleRestore(page, code);

  assert.equal(await restoreButton(page).count(), 0,
    'Restore must be gone the moment the core refuses it, not when a re-fetch lands');
  assert.match(await page.locator('section.manage').innerText(), /premium slots are currently in use/,
    'the capacity guidance replaces the impossible action');
  assert.equal(await page.locator('.manage-form').count(), 0, 'the dead-end form is closed');
  await page.close();
});

test('rejected Restore stays gone when the detail re-fetch FAILS', async () => {
  const code = 'd';
  const page = await browser.newPage();
  // Release a slot so Restore is legitimately offered again for this run.
  await freeOnePremiumSlot(code);
  await openPanel(page, code);
  await assert.doesNotReject(restoreButton(page).waitFor({ state: 'visible', timeout: 4000 }));

  // …and another surface takes it back before this page submits.
  await fillPremiumSlots(code);
  await page.route(`**/api/entry/${code}`, (route) => route.abort('failed'));

  await submitStaleRestore(page, code);

  assert.equal(await restoreButton(page).count(), 0,
    'a failed refresh must not resurrect the impossible action');
  assert.match(await page.locator('section.manage').innerText(), /premium slots are currently in use/);
  // The entry itself is untouched by the refused write.
  const { body } = await api(`/api/entry/${code}`);
  assert.equal((body as { status: string }).status, 'retired');
  await page.close();
});

test('a meaning-blocked retired entry never offers Restore and names its active owner', async () => {
  const owner = 'zzmgo';
  const shadow = 'zzmgs';
  // Built through supported routes only: the public create mints active
  // entries, so the shadow is created, retired, and only then
  // does an unrelated active owner take the same words.
  const madeShadow = await write('/api/entry', {
    code: shadow, expansion: 'fixture ownership meaning browser', type: 'expansion',
    reason: 'meaning availability browser fixture', approved_by: 'test',
  });
  assert.equal(madeShadow.status, 201);
  const retiredShadow = await write(`/api/entry/${shadow}/lifecycle`, {
    action: 'retire', reason: 'meaning availability browser fixture', approved_by: 'test', confirm: shadow,
  });
  assert.equal(retiredShadow.status, 200);
  const madeOwner = await write('/api/entry', {
    code: owner, expansion: 'browser meaning ownership fixture', type: 'expansion',
    reason: 'meaning availability browser fixture', approved_by: 'test',
  });
  assert.equal(madeOwner.status, 201);

  const { body } = await api(`/api/entry/${shadow}`);
  const lifecycle = (body as {
    lifecycle: { available: string[]; unavailable: string; meaningConflicts: { code: string }[] };
  }).lifecycle;
  assert.deepEqual(lifecycle.available, ['edit', 'delete']);
  assert.equal(lifecycle.unavailable, 'meaning-collision');
  assert.deepEqual(lifecycle.meaningConflicts.map((conflict) => conflict.code), [owner]);

  const page = await browser.newPage();
  await openPanel(page, shadow);
  assert.equal(await restoreButton(page).count(), 0, 'the impossible Restore control is absent on first render');
  const panel = await page.locator('section.manage').innerText();
  assert.match(panel, new RegExp(owner), 'the guidance names the active meaning owner');
  assert.match(panel, /same normalized words/, 'the guidance explains the collision boundary');
  await page.close();

  for (const code of [shadow, owner]) {
    const removed = await write(`/api/entry/${code}/lifecycle`, {
      action: 'delete', reason: 'meaning availability browser fixture cleanup', approved_by: 'test', confirm: code,
    });
    assert.equal(removed.status, 200);
  }
});

/** Open the Edit form for `code` and put a value in the expansion field. */
async function openEditWith(page: Page, code: string, text: string): Promise<void> {
  await page.waitForSelector('#edit-expansion');
  await page.fill('#edit-expansion', text);
  await page.fill('#lifecycle-reason', 'stale edit attempt');
}

test('a stale edit is refused and its form is reset, so it cannot be retried as-is', async () => {
  const code = 'pert';
  const page = await browser.newPage();
  await openPanel(page, code);

  // The owner starts editing from what the page loaded.
  await openEditWith(page, code, 'written by the stale form');

  // Another surface changes the same entry first.
  const { body: before } = await api(`/api/entry/${code}`);
  await write(`/api/entry/${code}/lifecycle`, {
    action: 'edit', reason: 'other surface wins the race', approved_by: 'other-surface',
    confirm: code, expected_version: (before as { version: number }).version,
    patch: { expansion: 'written by the other surface' },
  });

  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForFunction(() => !document.querySelector('.manage-form'), null, { timeout: 5000 });

  // The other surface's change survives untouched.
  const { body: after } = await api(`/api/entry/${code}`);
  assert.equal((after as { expansion: string }).expansion, 'written by the other surface',
    'the stale form must not overwrite the newer content');
  assert.equal((after as { version: number }).version, (before as { version: number }).version + 1,
    'exactly one write landed — the other surface\'s');

  // Reopening Edit shows the CURRENT wording, not the abandoned draft, so the
  // owner cannot resubmit a patch built against content that no longer exists.
  await page.locator('section.manage button', { hasText: /^Edit$/ }).click();
  assert.equal(await page.inputValue('#edit-expansion'), 'written by the other surface',
    'the form re-seeds from current content rather than retaining the stale draft');
  await page.close();
});

test('a stale edit stays refused and unretryable even when the detail refresh FAILS', async () => {
  const code = 'pert';
  const page = await browser.newPage();
  await openPanel(page, code);
  await openEditWith(page, code, 'second stale attempt');

  const { body: before } = await api(`/api/entry/${code}`);
  await write(`/api/entry/${code}/lifecycle`, {
    action: 'edit', reason: 'other surface wins again', approved_by: 'other-surface',
    confirm: code, expected_version: (before as { version: number }).version,
    patch: { expansion: 'other surface, second pass' },
  });

  // No refresh will succeed, so the panel must be safe on the rejection alone.
  await page.route(`**/api/entry/${code}`, (route) => route.abort('failed'));
  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForFunction(() => !document.querySelector('.manage-form'), null, { timeout: 5000 });

  assert.equal(await page.locator('.manage-form').count(), 0,
    'the stale form is closed even with no successful refresh');
  const { body: after } = await api(`/api/entry/${code}`);
  assert.equal((after as { expansion: string }).expansion, 'other surface, second pass',
    'content is unchanged by the refused stale edit');
  assert.equal((after as { version: number }).version, (before as { version: number }).version + 1);
  await page.close();
});

/** Create a disposable entry so a concurrent-delete scenario never removes a
 * seeded code other tests rely on. */
async function makeThrowaway(code: string, expansion: string): Promise<void> {
  const existing = await api(`/api/entry/${code}`);
  if (existing.status === 200) {
    await write(`/api/entry/${code}/lifecycle`, {
      action: 'delete', reason: 'clear fixture', approved_by: 'test', confirm: code,
    });
  }
  const made = await write('/api/entry', {
    code, expansion, type: 'expansion', reason: 'concurrent-delete fixture', approved_by: 'test',
  });
  assert.equal(made.status, 201, `fixture ${code} must exist`);
}

test('an entry deleted from another surface closes the open drawer immediately', async () => {
  const code = 'zzdel';
  await makeThrowaway(code, 'concurrent delete fixture');
  const page = await browser.newPage();
  await openPanel(page, code);
  assert.equal(await page.locator('.drawer').count(), 1, 'the drawer is open on the entry');

  // Another surface deletes it while this drawer is open.
  await write(`/api/entry/${code}/lifecycle`, {
    action: 'delete', reason: 'removed by another surface', approved_by: 'other-surface', confirm: code,
  });

  // The owner acts on the stale drawer. Everything on screen describes a record
  // that no longer exists, so the drawer must go — not just its buttons.
  await page.locator('section.manage button', { hasText: /^Retire$/ }).click();
  await page.fill('#lifecycle-reason', 'acting on a deleted entry');
  await page.fill('#lifecycle-confirm', code);
  await page.click('.manage-submit button:not(.btn-outline)');

  await page.waitForFunction(() => !document.querySelector('.drawer'), null, { timeout: 5000 });
  assert.equal(await page.locator('.drawer').count(), 0, 'the drawer closes rather than showing deleted content');
  // The deletion log loads on its own request, so wait for it rather than
  // assuming it arrived by the time the drawer closed. Asserting immediately
  // here is a race, and it failed intermittently before this wait was added.
  await page.waitForFunction(
    (c) => Boolean(document.querySelector('.app')?.textContent?.includes(c)),
    code, { timeout: 5000 },
  );
  await page.close();
});

test('a drawer for a deleted entry closes even when the detail refresh FAILS', async () => {
  const code = 'zzdel2';
  await makeThrowaway(code, 'concurrent delete fixture two');
  const page = await browser.newPage();
  await openPanel(page, code);
  assert.equal(await page.locator('.drawer').count(), 1);

  await write(`/api/entry/${code}/lifecycle`, {
    action: 'delete', reason: 'removed by another surface', approved_by: 'other-surface', confirm: code,
  });
  // No refresh can succeed: closing must follow from the rejection alone.
  await page.route(`**/api/entry/${code}`, (route) => route.abort('failed'));

  await page.locator('section.manage button', { hasText: /^Retire$/ }).click();
  await page.fill('#lifecycle-reason', 'acting on a deleted entry');
  await page.fill('#lifecycle-confirm', code);
  await page.click('.manage-submit button:not(.btn-outline)');

  await page.waitForFunction(() => !document.querySelector('.drawer'), null, { timeout: 5000 });
  assert.equal(await page.locator('.drawer').count(), 0,
    'a failed refresh must not leave deleted content on screen');
  await page.close();
});

test('the whole panel is reachable and operable by keyboard alone', async () => {
  const code = 'zzkbd';
  await makeThrowaway(code, 'keyboard access fixture');
  const page = await browser.newPage();
  await page.goto(URL_BASE);

  // Reach the row by keyboard and open it with Enter — rows are real buttons
  // with aria-labels, per the table standard's accessibility rules.
  const row = page.locator(`tr[aria-label="Open entry ${code}"]`);
  await row.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('section.manage');

  // Every action control is a focusable button with an accessible name.
  for (const label of ['Edit', 'Retire', 'Delete']) {
    const button = page.locator('section.manage button', { hasText: new RegExp(`^${label}$`) });
    assert.equal(await button.count(), 1, `${label} is present`);
    await button.focus();
    assert.equal(await button.evaluate((el) => el === document.activeElement), true, `${label} can hold focus`);
  }

  // Open Retire with the keyboard, fill it with the keyboard, submit with Enter.
  await page.locator('section.manage button', { hasText: /^Retire$/ }).focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.manage-form');
  // Reason is auto-focused for a non-edit action, so typing goes straight in.
  await page.keyboard.type('retired using only the keyboard');
  await page.locator('#lifecycle-confirm').focus();
  await page.keyboard.type(code);
  await page.keyboard.press('Enter');

  await page.waitForFunction(
    (c) => !document.querySelector('.manage-form') && document.body.innerText.includes(c),
    code, { timeout: 5000 },
  );
  const { body } = await api(`/api/entry/${code}`);
  assert.equal((body as { status: string }).status, 'retired', 'the keyboard-only path completed the action');

  // Escape closes an open form without acting.
  await page.locator('section.manage button', { hasText: /^Delete$/ }).focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.manage-form');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.manage-form'), null, { timeout: 4000 });
  const { body: after } = await api(`/api/entry/${code}`);
  assert.equal((after as { status: string }).status, 'retired', 'Escape cancelled without changing anything');
  await page.close();
});

test('a rejected confirmation reports why, changes nothing, and lets the owner correct it', async () => {
  const code = 'zzconfirm';
  await makeThrowaway(code, 'confirmation fixture');
  const page = await browser.newPage();
  await openPanel(page, code);

  await page.locator('section.manage button', { hasText: /^Delete$/ }).click();
  // The consequence is stated before any confirmation is possible.
  const consequence = await page.locator('.manage-form .consequence').innerText();
  assert.match(consequence, new RegExp(`Permanently removes ${code}`));
  assert.match(consequence, /cannot be undone/);

  await page.fill('#lifecycle-reason', 'testing a wrong confirmation');
  await page.fill('#lifecycle-confirm', code.toUpperCase());
  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForSelector('.manage-form [role="alert"]');

  const alert = await page.locator('.manage-form [role="alert"]').innerText();
  assert.match(alert, new RegExp(`does not match "${code}"`), 'the error names the mismatch');
  assert.match(alert, /nothing was changed/, 'and says nothing happened');
  const { body } = await api(`/api/entry/${code}`);
  assert.equal((body as { status: string }).status, 'active', 'the entry is untouched');

  // The form stays open so the owner can correct the confirmation and proceed.
  assert.equal(await page.locator('.manage-form').count(), 1, 'the form remains available to correct');
  await page.fill('#lifecycle-confirm', code);
  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForFunction(() => !document.querySelector('.drawer'), null, { timeout: 5000 });

  const gone = await api(`/api/entry/${code}`);
  assert.equal(gone.status, 404, 'the corrected confirmation completed the delete');
  // The deletion log records it, without the deleted wording. It arrives on its
  // own request after the action, so wait for it instead of racing it — this
  // assertion failed intermittently until the wait was added.
  await page.waitForFunction(
    (c) => Boolean(document.querySelector('.app')?.textContent?.includes(c)),
    code, { timeout: 5000 },
  );
  const logText = await page.locator('.app').innerText();
  assert.match(logText, new RegExp(code), 'the deletion log shows the code');
  assert.ok(!logText.includes('confirmation fixture'), 'but not what it used to mean');
  await page.close();
});

test('a fresh browser edits directly and records the new value in the change log', async () => {
  const code = 'zzedit';
  await makeThrowaway(code, 'edit fixture original');
  const page = await browser.newPage();
  await openPanel(page, code);

  assert.equal(await page.locator('section.manage button', { hasText: /^Edit$/ }).isEnabled(), true);

  await page.waitForSelector('#edit-expansion');
  assert.equal(await page.inputValue('#edit-expansion'), 'edit fixture original',
    'the form is seeded from current content');
  await page.fill('#edit-expansion', 'edit fixture updated');
  await page.fill('#lifecycle-reason', 'browser edit proof');
  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForFunction(() => !(document.querySelector('.manage-submit button') as HTMLButtonElement)?.disabled);
  assert.equal(await page.locator('#edit-expansion').count(), 1, 'saving keeps editing fields available');

  const { body } = await api(`/api/entry/${code}`);
  assert.equal((body as { expansion: string }).expansion, 'edit fixture updated');
  await page.waitForFunction(
    () => document.body.innerText.includes('browser edit proof'), null, { timeout: 5000 },
  );
  const drawerText = await page.locator('.drawer').innerText();
  assert.match(drawerText, /edit fixture updated/, 'the drawer shows the new value');
  assert.match(drawerText, /browser edit proof/, 'and the change log records the reason');
  assert.match(drawerText, /owner \(ui\)/, 'attributed to the surface that made it');

  await write(`/api/entry/${code}/lifecycle`, {
    action: 'delete', reason: 'fixture cleanup', approved_by: 'test', confirm: code,
  });
  await page.close();
});

test('a successful Restore reactivates the entry and the panel reflects it', async () => {
  const code = 'zzrest';
  await makeThrowaway(code, 'restore success fixture');
  // Retire it from another surface so the drawer opens on a restorable entry.
  await write(`/api/entry/${code}/lifecycle`, {
    action: 'retire', reason: 'set up a restorable entry', approved_by: 'test', confirm: code,
  });

  const page = await browser.newPage();
  await openPanel(page, code);

  // A retired, non-premium, non-class-X entry is offered Restore and no Retire.
  assert.equal(await restoreButton(page).count(), 1, 'Restore is offered for a restorable entry');
  assert.equal(await page.locator('section.manage button', { hasText: /^Retire$/ }).count(), 0,
    'and Retire is not, since it is already retired');
  assert.match(await page.locator('.drawer').innerText(), /retired/, 'the drawer shows the retired status');

  await restoreButton(page).click();
  const consequence = await page.locator('.manage-form .consequence').innerText();
  assert.match(consequence, new RegExp(`${code} becomes active again`),
    'the consequence is stated before confirming');

  await page.fill('#lifecycle-reason', 'browser restore proof');
  await page.fill('#lifecycle-confirm', code);
  await page.click('.manage-submit button:not(.btn-outline)');
  await page.waitForFunction(() => !document.querySelector('.manage-form'), null, { timeout: 5000 });

  // The registry actually changed.
  const { body } = await api(`/api/entry/${code}`);
  assert.equal((body as { status: string }).status, 'active', 'the entry is active again');

  // …and the panel re-read it: status flipped, and the offered actions swapped
  // back to Retire with Restore gone.
  await page.waitForFunction(
    () => document.querySelector('.drawer')?.textContent?.includes('browser restore proof') ?? false,
    null, { timeout: 5000 },
  );
  const drawer = await page.locator('.drawer').innerText();
  assert.match(drawer, /active/, 'the drawer shows the new status');
  assert.match(drawer, /browser restore proof/, 'the change log records the reason');
  assert.match(drawer, /owner \(ui\)/, 'attributed to the browser surface');
  assert.equal(await restoreButton(page).count(), 0, 'Restore is no longer offered');
  assert.equal(await page.locator('section.manage button', { hasText: /^Retire$/ }).count(), 1,
    'and Retire is offered again — the action set followed the state');

  // The code resolves once more.
  const resolved = await api(`/api/resolve?code=${code}`);
  assert.equal((resolved.body as { found: boolean }).found, true, 'a restored code resolves again');

  await write(`/api/entry/${code}/lifecycle`, {
    action: 'delete', reason: 'fixture cleanup', approved_by: 'test', confirm: code,
  });
  await page.close();
});


test('opening r&a immediately shows editable fields and saves with a blank optional reason', async () => {
  const code = 'r&a';
  const path = `/api/entry/${encodeURIComponent(code)}`;
  const { body: original } = await api(path);
  const page = await browser.newPage();
  await openPanel(page, code);
  await page.waitForSelector('#edit-expansion');
  assert.equal(await page.inputValue('#edit-expansion'), original.expansion, 'opening the entry directly exposes its editing fields');
  assert.equal(await page.inputValue('#edit-semantics'), original.semantics, 'directive semantics are editable immediately too');
  assert.equal(await page.locator('#lifecycle-confirm').count(), 0, 'ordinary editing has no repeated-code field');
  assert.equal(await page.getByLabel('Reason (optional)', { exact: true }).inputValue(), '');
  await page.fill('#edit-expansion', 'review and advise browser save fixture');
  const response = page.waitForResponse((res) => res.url() === URL_BASE + path + '/lifecycle' && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  const saved = await response;
  assert.equal(saved.status(), 200);
  const sent = saved.request().postDataJSON();
  assert.equal(sent.reason, '', 'the blank reason is sent honestly, not replaced with a made-up note');
  assert.equal('confirm' in sent, false, 'the browser does not manufacture a confirmation');
  const { body: entry } = await api(path);
  assert.equal(entry.expansion, 'review and advise browser save fixture');
  assert.equal(entry.version, original.version + 1);
  assert.ok(entry.change_log.some((row: { reason: string; approved_by: string }) => row.reason === '' && row.approved_by === 'owner (ui)'), 'change history still records the owner with a blank reason');
  await openPanel(page, code);
  assert.match(await page.locator('.drawer').innerText(), /review and advise browser save fixture/, 'the saved value survives reopening the page');
  await page.waitForSelector('#edit-expansion');
  await page.fill('#edit-expansion', original.expansion);
  await page.locator('#edit-expansion').press('Enter');
  await page.waitForFunction(() => !(document.querySelector('.manage-submit button') as HTMLButtonElement)?.disabled);
  assert.equal(await page.locator('#edit-expansion').count(), 1, 'Enter save keeps the editing fields visible');
  const restored = await api(path);
  assert.equal(restored.body.expansion, original.expansion, 'Enter also saves without a reason or typed code');
  await page.close();
});
