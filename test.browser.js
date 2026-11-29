/* global state, saveUser, renderApp, RECIPES, buildPlan, swapCandidates, dateOffset, today, uid */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const axeSource = require('axe-core').source;

const root = __dirname;
const screenshots = process.env.SCREENSHOT_DIR || '/tmp';
let passed = 0;
let failed = 0;
function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`✓ ${name}`); }
  else { failed++; console.error(`✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const mime = {
  '.html': 'text/html', '.js': 'text/javascript', '.webmanifest': 'application/manifest+json',
  '.json': 'application/json', '.png': 'image/png'
};
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(root, relative);
  if (!file.startsWith(`${root}${path.sep}`) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

let browser;
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--no-sandbox']
  });
  const errors = [];

  async function newPage() {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.goto(base);
    await page.waitForSelector('form[data-form="login"]');
    return { context, page };
  }

  async function axe(page, name) {
    await page.waitForTimeout(400);
    const toast = page.locator('.toast');
    if (await toast.count()) {
      await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 5000 });
    }
    await page.evaluate(axeSource);
    const results = await page.evaluate(async () => axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] }
    }));
    check(`axe: ${name}`, results.violations.length === 0,
      results.violations.map(v => `${v.id}: ${v.nodes.map(n => `${n.target.join(' ')} ${n.failureSummary}`).join(', ')}`).join(' | '));
  }

  async function tab(page, id) {
    await page.click(`button[data-action="tab"][data-tab="${id}"]`);
    await page.waitForSelector('.main h1');
  }

  const signup = await newPage();
  const page = signup.page;
  await axe(page, 'sign in');
  await page.click('[data-action="auth-mode"][data-mode="signup"]');

  await page.fill('#auth-username', 'ab');
  await page.fill('#auth-password', 'test-password');
  await page.fill('#auth-confirm', 'test-password');
  await page.click('.auth-card form button[type="submit"]');
  await page.waitForSelector('.form-error');
  check('signup rejects an invalid username', (await page.locator('.form-error').textContent()).includes('3–24'));

  await page.fill('#auth-username', 'browser-test');
  await page.fill('#auth-password', 'short');
  await page.fill('#auth-confirm', 'short');
  await page.click('.auth-card form button[type="submit"]');
  check('signup enforces the password minimum', await page.locator('#auth-password').evaluate(el => !el.validity.valid && el.validationMessage.length > 0));

  await page.fill('#auth-password', 'test-password');
  await page.fill('#auth-confirm', 'different-password');
  await page.click('.auth-card form button[type="submit"]');
  await page.waitForSelector('.form-error');
  check('signup rejects mismatched passwords', (await page.locator('.form-error').textContent()).includes('do not match'));

  await page.fill('#auth-username', 'browser-test');
  await page.fill('#auth-password', 'test-password');
  await page.fill('#auth-confirm', 'test-password');
  await page.click('.auth-card form button[type="submit"]');
  await page.waitForSelector('form[data-form="onboarding"]');

  const requiredFields = await page.locator('form[data-form="onboarding"]').evaluate(form =>
    Array.from(form.elements).filter(field => field.required).map(field => field.name));
  check('all required onboarding fields are explicit', JSON.stringify(requiredFields) === JSON.stringify([
    'name', 'age', 'sex', 'height', 'weight', 'daysPerWeek', 'activity', 'goal', 'diet'
  ]), requiredFields.join(', '));
  check('blank target weight is valid and optional', await page.locator('#ob-target').evaluate(el => !el.required && el.value === '' && el.validity.valid));
  check('free-text signup limits match import limits', await page.evaluate(() =>
    document.querySelector('#ob-allergies').maxLength === 1000 && document.querySelector('#ob-injuries').maxLength === 2000));
  await axe(page, 'onboarding');

  await page.fill('#ob-name', 'Browser Test');
  await page.fill('#ob-age', '29');
  await page.selectOption('#ob-sex', 'male');
  await page.fill('#ob-height', '180');
  await page.fill('#ob-weight', '80');
  await page.selectOption('#ob-days', '3');
  await page.selectOption('#ob-activity', 'moderate');
  await page.selectOption('#ob-goal', 'lose');
  await page.selectOption('#ob-diet', 'nonveg');
  await page.selectOption('#ob-experience', 'intermediate');
  await page.fill('#ob-allergies', 'peanuts, dairy');
  await page.fill('#ob-injuries', 'knee pain when squatting');
  await page.uncheck('input[name="equipment"][value="bodyweight"]');
  await page.check('input[name="equipment"][value="dumbbells"]');

  // Reproduce the reported retry: an invalid goal/target combination followed by
  // clearing the optional target must not leave stale browser validation behind.
  await page.fill('#ob-target', '85');
  await page.click('form[data-form="onboarding"] button[type="submit"]');
  await page.waitForSelector('.field-error');
  check('goal conflict explains the target error', (await page.locator('.field-error').textContent()).includes('target must be lower'));
  check('invalid target receives focus', await page.evaluate(() => document.activeElement.id === 'ob-target'));
  check('goal conflict sets custom validity', await page.locator('#ob-target').evaluate(el => el.validity.customError));
  await page.fill('#ob-target', '');
  check('editing target clears stale validation', await page.locator('#ob-target').evaluate(el => el.validity.valid && el.validationMessage === '' && !document.querySelector('.field-error')));

  await page.click('form[data-form="onboarding"] button[type="submit"]');
  await page.waitForSelector('.main h1');
  check('signup and onboarding reach dashboard without target', (await page.locator('.main').textContent()).includes('Browser'));

  const savedSignup = await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('trainer4u_db_v2'));
    const user = db.profiles['browser-test'];
    return {
      profile: user.profile,
      onboarded: user.onboarded,
      weights: user.logs.weights,
      session: localStorage.getItem('trainer4u_session_v2')
    };
  });
  check('signup persists the basic profile fields', savedSignup.profile.name === 'Browser Test' && savedSignup.profile.age === 29 &&
    savedSignup.profile.sex === 'male' && savedSignup.profile.height === 180 && savedSignup.profile.weight === 80 &&
    savedSignup.profile.activity === 'moderate' && savedSignup.profile.goal === 'lose' && savedSignup.profile.diet === 'nonveg');
  check('signup persists optional fields and blank target', savedSignup.profile.targetWeight === null &&
    savedSignup.profile.allergies === 'peanuts, dairy' && savedSignup.profile.injuries === 'knee pain when squatting' &&
    savedSignup.profile.experience === 'intermediate' && savedSignup.profile.daysPerWeek === 3);
  check('signup always includes bodyweight equipment', savedSignup.profile.equipment.includes('bodyweight') && savedSignup.profile.equipment.includes('dumbbells'));
  check('signup initializes progress and session', savedSignup.onboarded && savedSignup.profile.startWeight === 80 &&
    savedSignup.weights.length === 1 && savedSignup.weights[0].kg === 80 && savedSignup.session === 'browser-test');

  await page.reload();
  await page.waitForSelector('.main h1');
  check('reload restores the completed signup', (await page.locator('.userchip').textContent()) === 'Browser Test');

  await page.click('[data-action="open-settings"]');
  await page.click('[data-action="logout"]');
  await page.waitForSelector('form[data-form="login"]');
  await page.fill('#auth-username', 'browser-test');
  await page.fill('#auth-password', 'wrong-password');
  await page.click('.auth-card form button[type="submit"]');
  await page.waitForSelector('.form-error');
  check('login rejects a wrong password', (await page.locator('.form-error').textContent()).includes('does not match'));

  await page.click('[data-action="auth-mode"][data-mode="signup"]');
  await page.fill('#auth-username', 'BROWSER-TEST');
  await page.fill('#auth-password', 'test-password');
  await page.fill('#auth-confirm', 'test-password');
  await page.click('.auth-card form button[type="submit"]');
  await page.waitForSelector('.form-error');
  check('duplicate usernames are case-insensitive', (await page.locator('.form-error').textContent()).includes('already exists'));

  await page.click('[data-action="auth-mode"][data-mode="login"]');
  await page.fill('#auth-username', 'browser-test');
  await page.fill('#auth-password', 'test-password');
  await page.click('.auth-card form button[type="submit"]');
  await page.waitForSelector('.main h1');
  check('correct login restores the saved profile', (await page.locator('.userchip').textContent()) === 'Browser Test');
  await axe(page, 'dashboard dark');

  await page.click('[data-action="open-settings"]');
  await page.waitForSelector('[role="dialog"]');
  check('settings receives keyboard focus', await page.evaluate(() => !!document.activeElement.closest('[role="dialog"]')));
  await axe(page, 'settings modal');
  await page.focus('[data-action="delete-all"]');
  await page.keyboard.press('Tab');
  check('modal traps forward Tab', await page.evaluate(() => !!document.activeElement.closest('[role="dialog"]')));
  await page.keyboard.press('Escape');
  check('Escape returns focus to settings trigger', await page.evaluate(() => document.activeElement.dataset.action === 'open-settings'));

  await page.click('header [data-action="toggle-theme"]');
  check('light theme applies', await page.getAttribute('html', 'data-theme') === 'light');
  await axe(page, 'dashboard light');
  await page.click('header [data-action="toggle-theme"]');

  await tab(page, 'trainer');
  await page.waitForSelector('.why-list');
  const whyItems = await page.locator('.why-list li').allTextContents();
  check('trainer explains why the week looks like this', whyItems.length >= 3 && whyItems.some(text => text.includes('per week')), whyItems.join('|'));
  await axe(page, 'Trainer with plan rationale');

  // Exercise swap: pick a planned exercise that has valid alternatives, swap it,
  // confirm the UI updates and the choice persists in storage and across reload.
  const swapTarget = await page.evaluate(() => {
    const plan = buildPlan(state.user);
    for (const day of plan.schedule) {
      if (day.rest || day.recovery) continue;
      for (const ex of day.exercises) {
        const others = day.exercises.map(item => item.name).filter(name => name !== ex.name);
        if (swapCandidates(state.user, plan.mode, others, ex.name).length > 0) {
          return { day: day.weekday, name: ex.name };
        }
      }
    }
    return null;
  });
  check('trainer plan offers a swappable exercise', !!swapTarget);
  const swapSelector = `button[data-action="swap-exercise"][data-day="${swapTarget.day}"][data-name="${swapTarget.name}"]`;
  await page.click(swapSelector);
  await page.waitForSelector('.toast');
  const swapToast = await page.locator('.toast').textContent();
  check('swap toast names the replacement', swapToast.includes('Swapped') && swapToast.includes(swapTarget.name), swapToast);
  const swappedName = await page.evaluate(({ day, original }) => {
    const plan = buildPlan(state.user);
    const names = plan.schedule[day].exercises.map(ex => ex.name);
    return names.includes(original) ? '' : (state.user.planSwaps[plan.mode][day] || {})[original] || '';
  }, { day: swapTarget.day, original: swapTarget.name });
  check('swap replaces the exercise in the plan', swappedName.length > 0 && swappedName !== swapTarget.name);
  const storedSwaps = await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('trainer4u_db_v2'));
    return db.profiles['browser-test'].planSwaps || null;
  });
  check('swap persists to local storage', !!storedSwaps && Object.values(storedSwaps).some(byMode => Object.keys(byMode).length > 0));
  await page.reload();
  await page.waitForSelector('.main h1');
  await tab(page, 'trainer');
  const persistedNames = await page.locator('.exercise-name').allTextContents();
  check('swapped exercise survives a reload', persistedNames.includes(swappedName) && !persistedNames.includes(swapTarget.name), persistedNames.join('|'));
  await axe(page, 'Trainer with swapped exercise');

  // Personal records: a first weighted session sets the baseline silently; a
  // heavier follow-up is flagged as a record and listed on the Progress tab.
  await page.click(`button[data-action="log-workout"][data-day="${swapTarget.day}"]`);
  await page.waitForSelector('form[data-form="log-workout"]');
  await page.fill('input[name="w0"]', '60');
  await page.fill('input[name="r0"]', '8');
  await page.click('form[data-form="log-workout"] button[type="submit"]');
  await page.waitForSelector('.toast');
  const baselineToast = await page.locator('.toast').textContent();
  check('first weighted session sets a quiet baseline', baselineToast.includes('Workout logged') && !baselineToast.includes('personal record'), baselineToast);
  await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 5000 });
  await page.click(`button[data-action="log-workout"][data-day="${swapTarget.day}"]`);
  await page.waitForSelector('form[data-form="log-workout"]');
  check('modal shows the standing best', (await page.locator('.log-row .log-ex small').first().textContent()).includes('best 60 kg × 8'));
  await page.fill('input[name="w0"]', '70');
  await page.fill('input[name="r0"]', '8');
  await page.click('form[data-form="log-workout"] button[type="submit"]');
  await page.waitForSelector('.toast');
  const recordToast = await page.locator('.toast').textContent();
  check('heavier follow-up is flagged as a personal record', recordToast.includes('personal record'), recordToast);
  await tab(page, 'progress');
  await page.waitForSelector('.main h1');
  const recordCard = await page.locator('.card', { hasText: 'Personal records' }).textContent();
  check('progress lists the new record', recordCard.includes('70 kg × 8'), recordCard.slice(0, 200));
  await tab(page, 'trainer');

  // Form figures: at least one planned exercise carries an inline SVG guide that
  // renders, is labelled for screen readers, animates, and passes axe.
  const figIndex = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.exercise-cues')).findIndex(d => d.querySelector('svg.form-fig')));
  check('at least one planned exercise shows a form figure', figIndex >= 0);
  const figDetails = page.locator('.exercise-cues').nth(figIndex);
  await figDetails.locator('summary').click();
  const figSvg = figDetails.locator('svg.form-fig');
  check('form figure is visible once instructions open', await figSvg.isVisible());
  check('form figure has a descriptive label', ((await figSvg.getAttribute('aria-label')) || '').length > 15);
  check('moving figures include animation', await figSvg.locator('animate').count() > 0);
  check('numbered steps accompany the figure', await figDetails.locator('.cue-steps li').count() >= 3);
  await axe(page, 'Trainer with form figure open');

  await tab(page, 'chef');
  await page.fill('#chef-ingredients', 'chicken, rice');
  await page.click('form[data-form="chef-ingredients"] button[type="submit"]');
  await page.waitForSelector('.match-box');
  check('ingredient search renders matches', await page.locator('.match-box').count() > 0);
  await axe(page, 'Chef ingredient matches');

  await tab(page, 'nutritionist');
  await axe(page, 'Nutritionist');
  await page.locator('[data-action="open-custom-food"]').first().click();
  await page.waitForSelector('form[data-form="custom-food"]');
  await axe(page, 'custom food modal');
  await page.fill('#custom-name', 'Homemade dal');
  await page.fill('#custom-serving-label', '1 bowl');
  await page.fill('#custom-serving-grams', '250');
  await page.fill('#custom-calories', '280');
  await page.fill('#custom-protein', '18');
  await page.fill('#custom-carbs', '35');
  await page.fill('#custom-fat', '6');
  await page.click('form[data-form="custom-food"] button[type="submit"]');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  const customFood = await page.evaluate(() => state.user.customFoods[0]);
  check('custom food saves its serving and nutrition', !!customFood && customFood.name === 'Homemade dal' &&
    customFood.servingLabel === '1 bowl' && customFood.servingGrams === 250 && customFood.calories === 280);
  check('custom food appears in the logging library', await page.locator('#food-name optgroup[label="My foods"]').count() === 1);
  await page.selectOption('#food-name', `custom:${customFood.id}`);
  check('custom food defaults to its named serving', await page.locator('#food-unit').inputValue() === 'serving' &&
    (await page.locator('#food-portion-hint').textContent()).includes('1 bowl = 250 g'));
  await page.fill('#food-amount', '1.5');
  await page.selectOption('#food-meal', 'Lunch');
  await page.click('form[data-form="add-food"] button[type="submit"]');
  await page.waitForSelector('.food-name', { hasText: 'Homemade dal' });
  const customEntry = await page.evaluate(() => state.user.logs.food.find(entry => entry.name === 'Homemade dal'));
  check('serving logging scales custom nutrition', !!customEntry && customEntry.grams === 375 && customEntry.calories === 420 &&
    customEntry.protein === 27 && customEntry.carbs === 52.5 && customEntry.fat === 9);
  check('diary shows the named portion', (await page.locator('.food-name', { hasText: '1.5 × 1 bowl' }).textContent()).includes('1.5 × 1 bowl'));
  await page.selectOption('#food-name', 'db:Eggs');
  await page.selectOption('#food-unit', 'oz');
  await page.fill('#food-amount', '1');
  await page.selectOption('#food-meal', 'Snack');
  await page.click('form[data-form="add-food"] button[type="submit"]');
  const ounceEntry = await page.evaluate(() => state.user.logs.food[state.user.logs.food.length - 1]);
  check('built-in foods support ounce portions', ounceEntry.name === 'Eggs' && ounceEntry.grams === 28.3 && ounceEntry.portion === '1 oz');
  await tab(page, 'trainer');
  await page.fill('#plate-target', '100');
  const plateText = await page.locator('#plate-result').textContent();
  check('plate calculator shows plates per side and warm-up', plateText.includes('Each side') && plateText.includes('25') && plateText.includes('Warm-up'), plateText);
  await page.fill('#plate-target', '10');
  check('plate calculator flags weight below the bar', (await page.locator('#plate-result').textContent()).includes('lighter than the empty bar'));
  await tab(page, 'nutritionist');
  await page.fill('#food-filter', 'dosa');
  const dosaOptions = await page.locator('#food-name option').allTextContents();
  check('food filter narrows the list to matches', dosaOptions.length >= 2 && dosaOptions.every(text => text.toLowerCase().includes('dosa')), dosaOptions.join('|'));
  await page.selectOption('#food-name', 'db:Dosa');
  await page.selectOption('#food-meal', 'Breakfast');
  await page.click('form[data-form="add-food"] button[type="submit"]');
  const dosaEntry = await page.evaluate(() => state.user.logs.food[state.user.logs.food.length - 1]);
  check('filtered Indian food logs by weight', dosaEntry.name === 'Dosa' && dosaEntry.grams === 100);
  await page.fill('#food-filter', 'homemade');
  check('filter finds custom foods too', await page.locator('#food-name optgroup[label="My foods"] option').count() === 1);
  await page.fill('#food-filter', 'zzzz-no-such-food');
  check('filter shows an empty-state option', (await page.locator('#food-name option').textContent()).includes('No matches'));
  await page.fill('#food-filter', '');
  check('clearing the filter restores the full list', (await page.locator('#food-name option').count()) > 40);
  await page.click('[data-action="edit-custom-food"]');
  await page.waitForSelector('form[data-form="custom-food"]');
  check('edit custom food modal prefills the saved values', await page.evaluate(() =>
    document.querySelector('form[data-form="custom-food"] button[type="submit"]').textContent === 'Save changes' &&
    document.getElementById('custom-name').value === 'Homemade dal' &&
    document.getElementById('custom-serving-grams').value === '250'
  ));
  await page.fill('#custom-calories', '300');
  await page.click('form[data-form="custom-food"] button[type="submit"]');
  await page.waitForSelector('form[data-form="custom-food"]', { state: 'detached' });
  check('editing keeps the same custom food id', await page.evaluate(() => {
    const saved = state.user.customFoods;
    return saved.length === 1 && saved[0].calories === 300 && saved[0].name === 'Homemade dal';
  }));
  check('editing a custom food does not rewrite diary history', await page.evaluate(() =>
    state.user.logs.food.filter(item => item.name === 'Homemade dal').every(item => item.calories === 420)
  ));
  await axe(page, 'Nutritionist with custom foods');
  await page.screenshot({ path: path.join(screenshots, 'trainer4u-custom-foods-desktop.png'), fullPage: true });
  await tab(page, 'chef');
  await page.click('[data-action="recipe-open"]');
  await page.waitForSelector('[data-action="log-recipe"]');
  const loggedRecipeName = await page.evaluate(() => RECIPES[state.modal.index].name);
  await page.selectOption('#recipe-log-meal', 'Dinner');
  await page.click('[data-action="log-recipe"]');
  await page.waitForSelector('.modal-overlay', { state: 'detached' });
  check('recipe logs to the diary as one serving', await page.evaluate(() => {
    const entry = state.user.logs.food.find(item => item.portion === '1 serving');
    return !!entry && entry.meal === 'Dinner' && !entry.grams && entry.calories > 0;
  }));
  await tab(page, 'nutritionist');
  check('diary shows a recipe entry without a grams label', await page.evaluate(name => {
    const row = [...document.querySelectorAll('.food-row')].find(el => el.textContent.includes(name));
    return !!row && row.querySelector('.tiny').textContent.trim() === '1 serving';
  }, loggedRecipeName));

  // --- Repeat a recent day ---
  await page.evaluate(() => {
    const yesterday = dateOffset(-1);
    state.user.logs.food.filter(e => e.date === today()).slice(0, 2).forEach(e => { e.date = yesterday; });
    saveUser(); renderApp();
  });
  await page.waitForSelector('[data-action="repeat-food-day"]');
  check('repeat card lists yesterday', await page.evaluate(() => document.querySelector('[data-action="repeat-food-day"]').dataset.date === dateOffset(-1)));
  const todayCountBefore = await page.evaluate(() => state.user.logs.food.filter(e => e.date === today()).length);
  await page.click('[data-action="repeat-food-day"]');
  await page.waitForFunction(count => state.user.logs.food.filter(e => e.date === today()).length === count + 2, todayCountBefore);
  check('repeat copies yesterday\'s items into today', true);
  check('copies get fresh ids and today\'s date', await page.evaluate(() => {
    const yesterdayIds = new Set(state.user.logs.food.filter(e => e.date === dateOffset(-1)).map(e => e.id));
    return state.user.logs.food.filter(e => e.date === today()).every(e => !yesterdayIds.has(e.id));
  }));

  // --- Saved meals ---
  await page.click('[data-action="open-save-meal"]');
  await page.waitForSelector('form[data-form="save-meal"]');
  await axe(page, 'save meal modal');
  await page.fill('#saved-meal-name', 'Usual breakfast');
  await page.selectOption('#saved-meal-slot', 'Breakfast');
  await page.click('form[data-form="save-meal"] button[type="submit"]');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('meal is saved with its items', await page.evaluate(() => {
    const m = (state.user.savedMeals || [])[0];
    return !!m && m.name === 'Usual breakfast' && m.meal === 'Breakfast' && m.items.length === 1 && m.items[0].name === 'Dosa';
  }));
  const todayBeforeSavedLog = await page.evaluate(() => state.user.logs.food.filter(e => e.date === today()).length);
  await page.click('[data-action="log-saved-meal"]');
  await page.waitForFunction(count => state.user.logs.food.filter(e => e.date === today()).length === count + 1, todayBeforeSavedLog);
  check('logging a saved meal copies items into today', true);
  check('saved meal copies get fresh ids', await page.evaluate(() => {
    const ids = state.user.logs.food.map(e => e.id);
    return new Set(ids).size === ids.length;
  }));
  await page.click('[data-action="delete-saved-meal"]');
  check('saved meal deletes cleanly', await page.evaluate(() => (state.user.savedMeals || []).length === 0));

  await tab(page, 'progress');
  check('weight form defaults to metric', (await page.locator('label[for="weight-kg"]').textContent()).includes('kg'));
  await page.click('[data-action="open-settings"]');
  await page.waitForSelector('[data-action="toggle-units"]');
  await page.click('[data-action="toggle-units"]');
  await page.waitForSelector('[data-action="toggle-units"]:has-text("Imperial")');
  await page.click('[role="dialog"] .modal-head [data-action="close-modal"]');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('units setting switched to imperial', await page.evaluate(() => state.user.settings.units === 'imperial'));
  check('weight form switches to pounds', (await page.locator('label[for="weight-kg"]').textContent()).includes('lb'));
  await page.fill('#weight-kg', '176.4');
  await page.click('form[data-form="add-weight"] button[type="submit"]');
  check('imperial weigh-in stores kilograms', await page.evaluate(() => {
    const entry = state.user.logs.weights[state.user.logs.weights.length - 1];
    return entry && Math.abs(entry.kg - 80) < 0.15;
  }));
  check('recent weights table shows pounds', await page.evaluate(() =>
    [...document.querySelectorAll('.table-wrap')].some(el => el.textContent.includes('176.4 lb'))
  ));
  await tab(page, 'dashboard');
  check('dashboard shows imperial current weight', await page.evaluate(() => {
    const stat = [...document.querySelectorAll('.stat')].find(el => el.textContent.includes('Current weight'));
    return !!stat && stat.textContent.includes('lb');
  }));
  await page.click('[data-action="open-settings"]');
  await page.waitForSelector('[data-action="toggle-units"]');
  await page.click('[data-action="toggle-units"]');
  await page.waitForSelector('[data-action="toggle-units"]:has-text("Metric")');
  await page.click('[role="dialog"] .modal-head [data-action="close-modal"]');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('units switch back to metric', await page.evaluate(() => state.user.settings.units === 'metric'));
  await tab(page, 'progress');
  check('recent weights table shows kilograms again', await page.evaluate(() =>
    [...document.querySelectorAll('.table-wrap')].some(el => el.textContent.includes('80 kg'))
  ));
  await axe(page, 'Progress after units round-trip');
  await tab(page, 'doctor');
  await axe(page, 'Health check');
  await tab(page, 'progress');
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#workoutChart');
    return canvas && canvas.width > 0 && canvas.height > 0;
  });
  const chartDrawn = await page.evaluate(() => {
    const canvas = document.querySelector('#workoutChart');
    return canvas.toDataURL('image/png').length > 2000;
  });
  check('workout chart renders without weekStart error', chartDrawn);
  await axe(page, 'Progress');
  await page.screenshot({ path: path.join(screenshots, 'trainer4u-progress-desktop.png'), fullPage: true });
  await tab(page, 'dashboard');
  await page.screenshot({ path: path.join(screenshots, 'trainer4u-dashboard-desktop.png'), fullPage: true });

  // Real file-input import: markup must remain inert text and malformed data must not persist.
  const payload = '<svg onload=window.__importXss=1>';
  // Use the real export download so the backup path itself is covered.
  await page.click('[data-action="open-settings"]');
  const downloadPromise = page.waitForEvent('download');
  await page.click('[data-action="export-data"]');
  const backupDownload = await downloadPromise;
  const exported = JSON.parse(fs.readFileSync(await backupDownload.path(), 'utf8'));
  check('JSON export includes custom foods and portion labels', exported.customFoods.length === 1 &&
    exported.customFoods[0].name === 'Homemade dal' && exported.logs.food.some(entry => entry.portion === '1.5 × 1 bowl'));
  await page.keyboard.press('Escape');
  exported.profile.name = payload;
  exported.logs.food.push({ date: await page.evaluate(() => today()), meal: 'Snack', name: payload, grams: 100, calories: 10, protein: 1, carbs: 1, fat: 0 });
  await page.evaluate(() => { window.__importXss = 0; });
  await page.click('[data-action="open-settings"]');
  await page.setInputFiles('#import-file', { name: 'import.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('imported markup displays as text', (await page.locator('.userchip').textContent()) === payload);
  check('stored import payload did not execute', await page.evaluate(() => window.__importXss === 0));
  await tab(page, 'nutritionist');
  check('imported food markup is escaped', await page.locator('.food-name', { hasText: payload }).count() === 1);
  check('custom food library survives import', await page.evaluate(() => state.user.customFoods.length === 1 && state.user.customFoods[0].name === 'Homemade dal'));
  check('custom diary entry survives import', await page.locator('.food-name', { hasText: '1.5 × 1 bowl' }).count() === 1);

  const beforeMalformed = await page.evaluate(() => localStorage.getItem('trainer4u_db_v2'));
  await page.click('[data-action="open-settings"]');
  await page.setInputFiles('#import-file', {
    name: 'bad.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ profile: {}, logs: { food: [null] } }))
  });
  await page.waitForSelector('.toast.show');
  check('malformed import leaves saved data unchanged', await page.evaluate(() => localStorage.getItem('trainer4u_db_v2')) === beforeMalformed);
  await page.keyboard.press('Escape');

  // Encrypted backup round-trip: export with a password, change the data, restore from the envelope.
  await page.click('[data-action="open-settings"]');
  await page.click('[data-action="export-encrypted"]');
  await page.waitForSelector('form[data-form="backup-password"]');
  await axe(page, 'Encrypted export dialog');
  const encDownloadPromise = page.waitForEvent('download');
  await page.fill('#backup-password', 'backup-pass-123');
  await page.fill('#backup-password-confirm', 'backup-pass-123');
  await page.click('form[data-form="backup-password"] button[type="submit"]');
  const encDownload = await encDownloadPromise;
  const envelope = JSON.parse(fs.readFileSync(await encDownload.path(), 'utf8'));
  check('encrypted export downloads an envelope', envelope.encrypted === true && envelope.kdf.name === 'PBKDF2' &&
    envelope.kdf.iterations === 250000 && envelope.cipher.name === 'AES-GCM' && typeof envelope.data === 'string');
  check('encrypted export contains no plaintext data', !JSON.stringify(envelope).includes('Homemade dal'));
  await page.evaluate(() => {
    state.user.customFoods.push({ id: 'marker-food', name: 'Marker food', servingLabel: '1 piece', servingGrams: 50, calories: 100, protein: 5, carbs: 10, fat: 2 });
    saveUser();
  });
  await page.click('[data-action="open-settings"]');
  await page.setInputFiles('#import-file', { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(envelope)) });
  await page.waitForSelector('form[data-form="backup-password"]');
  check('encrypted import asks for the backup password', await page.locator('h2', { hasText: 'Unlock encrypted backup' }).count() === 1);
  await page.fill('#backup-password', 'wrong-password');
  await page.click('form[data-form="backup-password"] button[type="submit"]');
  await page.waitForSelector('form[data-form="backup-password"] .field-error');
  check('wrong backup password keeps data unchanged', await page.evaluate(() => state.user.customFoods.length === 2));
  await page.fill('#backup-password', 'backup-pass-123');
  await page.click('form[data-form="backup-password"] button[type="submit"]');
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
  check('encrypted import restores the exported data', await page.evaluate(() =>
    state.user.customFoods.length === 1 && state.user.customFoods[0].name === 'Homemade dal'
  ));

  await page.setViewportSize({ width: 390, height: 844 });
  check('custom foods layout fits a 390px screen', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await axe(page, 'Nutritionist custom foods mobile');
  await page.screenshot({ path: path.join(screenshots, 'trainer4u-custom-foods-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.locator('[data-action="delete-custom-food"]').click();
  check('deleting a custom food clears only the library', await page.evaluate(() => state.user.customFoods.length === 0 &&
    state.user.logs.food.some(entry => entry.name === 'Homemade dal' && entry.portion === '1.5 × 1 bowl')));
  check('deleted custom food remains in diary history', await page.locator('.food-name', { hasText: '1.5 × 1 bowl' }).count() === 1);

  // Verify offline reload using the actual service worker.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForSelector('.main h1');
  await signup.context.setOffline(true);
  await page.reload();
  await page.waitForSelector('.main h1');
  check('offline reload renders the app', true);
  // --- Progress photos ---
  await tab(page, 'photos');
  await page.waitForFunction(() => {
    const el = document.querySelector('#photo-mount .empty');
    return el && el.textContent.includes('No photos yet');
  });
  check('photos tab opens with an empty timeline', true);
  const pngA = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const pngB = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('#photo-file', { name: 'front.png', mimeType: 'image/png', buffer: pngA });
  await page.waitForFunction(() => document.querySelectorAll('#photo-mount .photo-card').length === 1);
  check('added photo appears in the timeline', true);
  const storedPhotos = await page.evaluate(() => new Promise(resolve => {
    const req = indexedDB.open('trainer4u_photos_v1', 1);
    req.onsuccess = () => {
      const getAll = req.result.transaction('photos', 'readonly').objectStore('photos').getAll();
      getAll.onsuccess = () => resolve(getAll.result.map(p => ({ note: p.note, type: p.blob.type, w: p.w })));
    };
    req.onerror = () => resolve([]);
  }));
  check('photo is stored on-device in IndexedDB as a shrunken jpeg', storedPhotos.length === 1 && storedPhotos[0].type === 'image/jpeg' && storedPhotos[0].w === 1, JSON.stringify(storedPhotos));
  await page.fill('#photo-note', 'week 1');
  await page.setInputFiles('#photo-file', { name: 'side.png', mimeType: 'image/png', buffer: pngB });
  await page.waitForFunction(() => document.querySelectorAll('#photo-mount .photo-card').length === 2);
  check('second photo keeps its note', (await page.locator('#photo-mount').textContent()).includes('week 1'));
  await page.locator('[data-action="photo-compare-toggle"]').nth(0).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-action="photo-compare-toggle"]').length === 2);
  await page.locator('[data-action="photo-compare-toggle"]').nth(1).click();
  await page.waitForSelector('#photo-compare .photo-compare-grid');
  check('before/after compare shows two photos', await page.locator('#photo-compare .photo-compare-grid img').count() === 2);
  const compareText = await page.locator('#photo-compare').textContent();
  check('compare panel labels before and after', compareText.includes('Before') && compareText.includes('After'));
  await axe(page, 'photos');
  await page.locator('.photo-card .photo-open').first().click();
  await page.waitForSelector('.photo-view-img');
  check('tapping a photo opens the large view', true);
  await page.click('.modal .icon-btn.close');
  await page.locator('[data-action="photo-delete"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('#photo-mount .photo-card').length === 1);
  check('deleting removes the photo', true);
  await page.reload();
  await page.waitForSelector('.main h1');
  await tab(page, 'photos');
  await page.waitForFunction(() => document.querySelectorAll('#photo-mount .photo-card').length === 1);
  check('photos survive a reload (still on-device)', true);

  // --- Printable weekly plan ---
  await tab(page, 'trainer');
  await page.evaluate(() => { window.__prints = 0; window.print = () => { window.__prints += 1; }; });
  await page.click('[data-action="print-plan"]');
  check('print button calls window.print', await page.evaluate(() => window.__prints === 1));
  await page.emulateMedia({ media: 'print' });
  const printState = await page.evaluate(() => ({
    topbar: getComputedStyle(document.querySelector('.topbar')).display,
    tabs: getComputedStyle(document.querySelector('.tabs')).display,
    dayCards: Array.from(document.querySelectorAll('.day-card')).filter(el => getComputedStyle(el).display !== 'none').length,
    history: getComputedStyle(document.querySelector('#history-list').closest('.card')).display,
    printHead: getComputedStyle(document.querySelector('.print-only')).display,
    buttonsVisible: Array.from(document.querySelectorAll('.day-card .btn')).some(el => getComputedStyle(el).display !== 'none')
  }));
  check('print hides chrome and history, keeps the week', printState.topbar === 'none' && printState.tabs === 'none' && printState.dayCards === 7 && printState.history === 'none' && printState.printHead === 'block' && !printState.buttonsVisible, JSON.stringify(printState));
  await page.emulateMedia({ media: 'screen' });
  check('screen styles restore after print emulation', await page.evaluate(() => getComputedStyle(document.querySelector('.topbar')).display !== 'none'));

  // --- Dashboard quick log (water + sleep) ---
  await tab(page, 'dashboard');
  check('dashboard has the quick log card', await page.evaluate(() => !!document.querySelector('.quick-log')));
  await page.click('.quick-log [data-action="hydrate"][data-delta="1"]');
  await page.waitForFunction(() => document.querySelector('#quick-cups') && document.querySelector('#quick-cups').textContent.trim().startsWith('1'));
  check('quick log +1 cup increments the counter', true);
  await page.click('.quick-log [data-action="hydrate"][data-delta="-1"]');
  await page.click('.quick-log [data-action="hydrate"][data-delta="-1"]');
  await page.waitForFunction(() => document.querySelector('#quick-cups') && document.querySelector('#quick-cups').textContent.trim().startsWith('0'));
  check('quick log cups never drop below zero', true);
  await page.fill('#quick-sleep-hours', '7.5');
  await page.selectOption('#quick-sleep-quality', '4');
  await page.click('.quick-log button[type="submit"]');
  await page.waitForFunction(() => state.user.logs.sleep.some(s => s.hours === 7.5 && s.quality === 4));
  check('quick sleep entry is stored', true);
  await tab(page, 'doctor');
  check('doctor sleep log shows the quick entry', await page.evaluate(() => document.querySelector('.main').textContent.includes('7.5')));

  // --- Workout reminder (opt-in) ---
  await tab(page, 'dashboard');
  check('reminder banner hidden by default (opt-in)', await page.evaluate(() => !document.querySelector('.reminder-banner')));
  await page.click('[data-action="open-settings"]');
  await page.click('[data-action="toggle-reminders"]');
  await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 5000 });
  await page.click('.modal [data-action="close-modal"]');
  await page.evaluate(() => { state.user.logs.workouts = state.user.logs.workouts.filter(w => w.date !== today()); state.user.profile.daysPerWeek = 7; saveUser(); renderApp(); });
  check('reminder banner appears on an unlogged training day', await page.evaluate(() => !!document.querySelector('.reminder-banner')));
  await page.click('[data-action="dismiss-reminder"]');
  check('dismiss hides the banner for today', await page.evaluate(() => !document.querySelector('.reminder-banner')));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.main');
  await tab(page, 'dashboard');
  check('dismissal persists across a reload', await page.evaluate(() => !document.querySelector('.reminder-banner')));
  await page.evaluate(() => { state.user.settings.reminders = false; state.user.profile.daysPerWeek = 3; saveUser(); renderApp(); });
  // --- Week in review (Sunday dashboard card) ---
  await tab(page, 'dashboard');
  check('week review card stays hidden on weekdays', await page.evaluate(() => new Date().getDay() === 0 ? true : !document.querySelector('.week-review')));
  await page.evaluate(() => {
    state.user.logs.workouts.push({ id: uid(), date: dateOffset(-2), day: 'Push', exercises: [] });
    state.user.logs.workouts.push({ id: uid(), date: dateOffset(-4), day: 'Pull', exercises: [] });
    state.user.logs.food.push({ id: uid(), date: dateOffset(-1), meal: 'Lunch', name: 'Test meal', grams: 300, calories: 700, protein: 30, carbs: 70, fat: 20 });
    state.user.logs.weights.push({ date: dateOffset(-6), kg: 80 });
    state.user.logs.weights.push({ date: dateOffset(0), kg: 79.4 });
    saveUser();
    window.__origGetDay = Date.prototype.getDay;
    Date.prototype.getDay = () => 0;
    renderApp();
  });
  await page.waitForSelector('.week-review');
  check('week review card appears on Sunday', true);
  check('week review shows sessions and food days', await page.evaluate(() => {
    const text = document.querySelector('.week-review').textContent;
    return text.includes('/7') && text.includes('Days food logged') && text.includes('Sessions done');
  }));
  check('week review shows the weight change', await page.evaluate(() => document.querySelector('.week-review').textContent.includes('0.6')));
  check('week review shows the weekly calorie average', await page.evaluate(() => document.querySelector('.week-review').textContent.includes('Avg calories')));
  await axe(page, 'week in review card');
  await page.evaluate(() => { Date.prototype.getDay = window.__origGetDay; delete window.__origGetDay; renderApp(); });
  check('week review card hides again after Sunday', await page.evaluate(() => new Date().getDay() === 0 ? true : !document.querySelector('.week-review')));

  await signup.context.setOffline(false);

  await tab(page, 'dashboard');
  await page.evaluate(() => { state.user.profile.name = 'Browser Test'; saveUser(); renderApp(); });
  await page.setViewportSize({ width: 390, height: 844 });
  check('390px layout has no horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await axe(page, 'dashboard mobile');
  await page.screenshot({ path: path.join(screenshots, 'trainer4u-dashboard-mobile.png'), fullPage: true });
  await signup.context.close();

  // The seeded profile exercises populated charts and history.
  const demo = await newPage();
  await demo.page.fill('#auth-username', 'demo');
  await demo.page.fill('#auth-password', 'demo1234');
  await demo.page.click('.auth-card form button[type="submit"]');
  await demo.page.waitForSelector('.main h1');
  await tab(demo.page, 'progress');
  await demo.page.waitForTimeout(200);
  check('demo charts render', await demo.page.evaluate(() => {
    const canvas = document.querySelector('#weightChart');
    return canvas && canvas.width > 0 && canvas.height > 0;
  }));
  const exerciseOptions = await demo.page.evaluate(() => {
    const sel = document.querySelector('[data-change="exercise-trend"]');
    return sel ? [...sel.options].map(o => o.value) : [];
  });
  check('strength trend card lists logged exercises', exerciseOptions.length >= 1, exerciseOptions.join('|'));
  check('strength chart draws without an empty state', await demo.page.evaluate(() => {
    const canvas = document.querySelector('#strengthChart');
    return !!canvas && canvas.width > 0 && !canvas.closest('.chart-wrap').querySelector('.chart-empty');
  }));
  if (exerciseOptions.length > 1) {
    await demo.page.selectOption('[data-change="exercise-trend"]', exerciseOptions[1]);
    check('exercise select switches the strength chart', await demo.page.evaluate(() => state.exerciseTrend === document.querySelector('[data-change="exercise-trend"]').value));
  }
  await axe(demo.page, 'populated Progress');
  await demo.page.screenshot({ path: path.join(screenshots, 'trainer4u-progress-populated.png'), fullPage: true });
  await tab(demo.page, 'trainer');
  await demo.page.waitForSelector('.rest-btn');
  await demo.page.click('.rest-btn');
  await demo.page.waitForSelector('#rest-timer:not([hidden])');
  const readTimerTotal = () => demo.page.evaluate(() => {
    const [m, s] = document.getElementById('rest-timer-time').textContent.split(':').map(Number);
    return m * 60 + s;
  });
  check('rest timer starts from an exercise card', await demo.page.evaluate(() => {
    const chip = document.getElementById('rest-timer');
    return !chip.hidden && chip.querySelector('.rest-timer-label').textContent.startsWith('Rest - ');
  }));
  const startedAt = await readTimerTotal();
  check('rest timer counts within the prescribed rest', startedAt > 0 && startedAt <= 90, `total=${startedAt}`);
  await demo.page.click('#rest-timer-pause');
  await demo.page.waitForTimeout(150);
  const pausedOnce = await readTimerTotal();
  await demo.page.waitForTimeout(700);
  check('rest timer pause holds the countdown', (await readTimerTotal()) === pausedOnce, `${pausedOnce}`);
  check('rest timer pause toggles to Resume', (await demo.page.locator('#rest-timer-pause').textContent()) === 'Resume');
  await demo.page.click('#rest-timer [data-action="rest-timer-add"]');
  check('rest timer +30s extends a paused countdown', (await readTimerTotal()) >= pausedOnce + 29, `${pausedOnce}`);
  await demo.page.click('#rest-timer [data-action="rest-timer-stop"]');
  check('rest timer dismisses on Done', await demo.page.evaluate(() => document.getElementById('rest-timer').hidden));

  const tuneSets = () => demo.page.locator('.exercise').first().locator('.exercise-head .badge').textContent();
  const setsBefore = parseInt(await tuneSets(), 10);
  await demo.page.locator('.exercise').first().locator('[data-action="plan-edit-sets"][data-dir="1"]').click();
  await demo.page.waitForTimeout(200);
  check('plan tuning adds a set', parseInt(await tuneSets(), 10) === setsBefore + 1, `before=${setsBefore}`);
  await demo.page.locator('.exercise').first().locator('[data-action="plan-edit-sets"][data-dir="-1"]').click();
  await demo.page.waitForTimeout(200);
  check('plan tuning removes a set back', parseInt(await tuneSets(), 10) === setsBefore);
  const cardsBefore = await demo.page.locator('.exercise').count();
  await demo.page.locator('.exercise').first().locator('[data-action="plan-edit-remove"]').click();
  await demo.page.waitForTimeout(200);
  check('plan tuning remove drops the exercise', (await demo.page.locator('.exercise').count()) === cardsBefore - 1);
  check('plan tuning shows a restore row', await demo.page.locator('.removed-row [data-action="plan-edit-restore"]').first().isVisible());
  await demo.page.locator('.removed-row [data-action="plan-edit-restore"]').first().click();
  await demo.page.waitForTimeout(200);
  check('plan tuning restore brings the exercise back', (await demo.page.locator('.exercise').count()) === cardsBefore);
  await demo.context.close();

  check('no uncaught browser JavaScript errors', errors.length === 0, errors.join(' | '));
  await browser.close();
})().catch(error => {
  failed++;
  console.error(error);
}).finally(async () => {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
  console.log(`\nBrowser checks passed: ${passed}  Failed: ${failed}`);
  if (failed) process.exitCode = 1;
});
