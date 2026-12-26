import { test, expect, type Page, type Route } from '@playwright/test';
import { bus, train, page as snapshot, query, railLocations, connection } from './fixtures.ts';
import { queryString } from '../model.ts';
import type { Journey, RailJourney } from '../contracts.ts';
async function openFilters(page: Page) {
  if (!await page.locator('#filter-panel').getAttribute('open').then(v => v !== null)) await page.locator('#filter-panel>summary').click();
}
const share = (overrides = {}) => `/?${queryString({ ...query, ...overrides })}`;
type Scenario = { many?: boolean; partial?: boolean; expired?: boolean; slow?: boolean; today?: boolean; empty?: boolean; rate?: boolean; connection?: boolean; nullable?: boolean };
async function mock(page: Page, scenario: Scenario = {}) {
  const requests: URL[] = [];
  await page.clock.install({ time: new Date('2026-11-05T12:00:00Z') });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:4173') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    requests.push(url);
    const fulfill = (data: unknown, status = 200) => route.fulfill({ status, json: data });
    if (scenario.rate && url.pathname.endsWith('providers')) return route.fulfill({ status: 429, headers: { 'retry-after': '60' }, json: { error: { code: 'RATE_LIMITED' } } });
    if (url.pathname.endsWith('providers')) return fulfill({ providers: url.pathname.includes('train') ? [{ id: 'trenitalia' }, { id: 'italo' }] : [{ id: 'itabus' }] });
    if (url.pathname.endsWith('train-locations')) return fulfill(railLocations(url.searchParams.get('query')!));
    if (url.pathname.endsWith('locations')) return fulfill({ locations: [{ provider: 'itabus', id: 'ROM', name: 'Roma', city: 'Roma', source: 'live' }, { provider: 'itabus', id: 'COS', name: 'Cosenza', city: 'Cosenza', source: 'live' }], errors: [] });
    if (scenario.expired && url.searchParams.has('searchId')) return fulfill({ error: { code: 'SEARCH_EXPIRED' } }, 410);
    const provider = url.searchParams.get('provider') ?? 'trenitalia';
    if (scenario.partial && provider === 'italo') return fulfill({ ...snapshot([]), errors: [{ provider, code: 'QUOTE_UNAVAILABLE', message: 'Synthetic provider failure' }] }, 503);
    if (scenario.slow && provider === 'trenitalia') await new Promise(r => setTimeout(r, 650));
    let journeys: Array<Journey | RailJourney> = scenario.empty ? [] : [provider === 'itabus' ? bus() : train(0, provider as 'trenitalia' | 'italo')];
    if (scenario.connection && provider === 'italo') journeys = [connection()];
    if (scenario.many && provider === 'trenitalia') journeys = Array.from({ length: 53 }, (_,i) => train(i));
    if (scenario.today) journeys = [0,1].map(i => ({ ...bus(i), departure: `2026-11-05T${i ? '22' : '08'}:00:00+01:00`, arrival: i ? '2026-11-06T05:00:00+01:00' : '2026-11-05T15:00:00+01:00' }));
    if (scenario.nullable && provider === 'itabus') journeys = [{ ...bus(), price: null, available: false }];
    if (scenario.nullable && provider === 'trenitalia') journeys = [{ ...train(), changes: 1, warnings: ['Synthetic: biglietto urbano escluso'], legs: [{ ...train().legs[0]!, trainNumber: 'UB', transportMode: 'urban_transfer', includedInPrice: false }] }];
    if (scenario.nullable && provider === 'italo') journeys = [{ ...train(0, 'italo'), legs: [{ ...train(0, 'italo').legs[0]!, trainNumber: 'UB', transportMode: 'urban_transfer', includedInPrice: true }] }];
    return fulfill({ ...snapshot(journeys, Number(url.searchParams.get('offset') ?? 0)), errors: journeys.length ? [] : [{ provider, code: 'NO_JOURNEYS', message: 'Synthetic empty' }] });
  });
  return requests;
}
test('search form, keyboard autocomplete, share URL and official link', async ({ page }) => {
  const requests = await mock(page);
  await page.goto('/');
  await expect(page.getByText('Scegli la tratta e la data per confrontare le partenze.')).toBeVisible();
  await page.getByText('Bus', { exact: true }).first().click();
  await page.locator('#origin').fill('Ro');
  await expect(page.locator('#origin-options')).toBeVisible();
  await page.locator('#origin').press('ArrowDown'); await page.locator('#origin').press('Enter');
  await expect(page.locator('#origin')).toHaveValue('Roma');
  await page.locator('#destination').fill('Cosenza'); await page.locator('#destination').press('Escape');
  await page.locator('#date').fill('2027-01-15');
  await page.getByRole('button', { name: 'Cerca', exact: true }).click();
  await expect(page.locator('#search-status')).toContainText('Ricerca completata');
  await expect(page.locator('#trip-list article')).toHaveCount(1);
  await expect(page.locator('#trip-list')).toContainText('Rende Cosenza Nord');
  await expect(page.locator('#trip-list')).toContainText('16 gen 2027');
  await expect(page.locator('#trip-list')).toContainText('Cambi non dichiarati');
  await expect(page.locator('#search-status')).toContainText('1 viaggio trovato');
  await expect(page.locator('.fare')).toContainText('per persona o complessivo');
  await expect(page.locator('.trip-details')).toContainText('10:58');
  await expect(page.locator('#coverage')).toContainText('Risultati conservati fino alle');
  await expect(page.locator('#trip-list a.booking')).toHaveAttribute('href', 'https://app.itabus.it/');
  expect(new URL(page.url()).searchParams.get('mode')).toBe('bus');
  expect(requests.filter(r => r.pathname.endsWith('/journeys'))).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('both modes, partial failure and progressive results preserve the successful operator', async ({ page }, testInfo) => {
  await mock(page, { partial: true, slow: true });
  await page.goto(share());
  await expect(page.locator('#trip-list')).toContainText('Rende Cosenza Nord');
  await expect(page.locator('#search-status')).toContainText('Ricerca incompleta');
  await expect(page.locator('#trip-list article')).toHaveCount(2);
  await expect(page.locator('#coverage')).toContainText('QUOTE_UNAVAILABLE');
  await expect(page.locator('#sort-note')).toContainText('Confronto parziale');
  await expect(page.locator('#suggestions')).toContainText('confronto incompleto');
  await page.locator('#trip-list article').first().scrollIntoViewIfNeeded();
  await page.screenshot({path: `test-results/comparison-${testInfo.project.name}.png`});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#sort').selectOption('duration');
  await expect(page.locator('#trip-list article').first()).toContainText('Trenitalia');
  await openFilters(page);
  await page.locator('#filters [name="mode"]').selectOption('bus');
  await expect(page.locator('#trip-list article')).toHaveCount(1);
});
test('rail only loads all 53 results and sorts/filters the whole loaded coverage', async ({ page }) => {
  const requests = await mock(page, { many: true });
  await page.goto(share({ mode: 'train' }));
  await expect(page.locator('#search-status')).toContainText('54 viaggi trovati');
  await expect(page.locator('#trip-list article')).toHaveCount(54);
  await page.locator('#sort').selectOption('price');
  await expect(page.locator('#trip-list article').first()).toContainText('44,80 EUR');
  await openFilters(page);
  await page.locator('#filters [name="maxPrice"]').fill('45');
  await expect(page.locator('#trip-list article')).toHaveCount(3);
  const continuation = requests.find(r => r.searchParams.has('searchId'))!;
  expect([...continuation.searchParams.keys()].sort()).toEqual(['limit','offset','searchId']);
  await expect(page.locator('#sort-note')).toContainText('tutti i risultati');
});
test('today hides elapsed departures; toggle retains original date and overnight arrival', async ({ page }) => {
  const requests = await mock(page, { today: true });
  await page.goto(share({ mode: 'bus', date: '2026-11-05' }));
  await expect(page.locator('#trip-list article')).toHaveCount(1);
  await openFilters(page);
  await expect(page.locator('#filters [name="future"]')).toBeChecked();
  await expect(page.locator('#trip-list')).toContainText('6 nov 2026');
  await openFilters(page);
  await page.locator('#filters [name="future"]').uncheck();
  await expect(page.locator('#trip-list article')).toHaveCount(2);
  expect(requests.filter(r => r.pathname.endsWith('/journeys'))).toHaveLength(1);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-05');
  await expect(page.locator('.availability').first()).toHaveText('Già partita');
  await page.clock.fastForward(9 * 3600_000 + 60_000);
  await expect(page.locator('.availability').last()).toHaveText('Già partita');
  await expect(page.locator('a.suggestion')).toHaveCount(0);
  await expect(page.locator('a.booking')).toHaveCount(0);
});
test('null fare, excluded UB transfer, details and source remain explicit', async ({ page }) => {
  await mock(page, { nullable: true }); await page.goto(share());
  await expect(page.locator('#trip-list article')).toHaveCount(3);
  const busResult = page.locator('#trip-list article').filter({ hasText: 'Itabus' });
  await expect(busResult.locator('.fare')).toContainText('Non disponibile');
  await expect(busResult.locator('.fare')).not.toContainText('0,00');
  const railResult = page.locator('#trip-list article').filter({ hasText: 'Trenitalia' });
  await expect(railResult.locator('.fare')).toContainText('Trasferimento urbano escluso dal prezzo');
  await expect(railResult.locator('.fare')).not.toContainText('Totale');
  await expect(railResult.locator('.warnings')).toContainText('escluso');
  await railResult.locator('summary').click();
  await expect(railResult.locator('.legs')).toContainText('Trasferimento urbano');
  await expect(railResult.locator('.legs')).not.toContainText('Treno UB');
  await expect(railResult.locator('.trip-details')).toContainText('Synthetic quote fixture');
  const includedTransfer = page.locator('#trip-list article').filter({ hasText: 'Italo' });
  await includedTransfer.locator('summary').click();
  await expect(includedTransfer.locator('.legs')).toContainText('Trasferimento urbano');
  await expect(includedTransfer.locator('.legs')).not.toContainText('Inclusione nel prezzo non dichiarata');
  await railResult.locator('summary').focus(); await page.keyboard.press('Enter');
  await expect(railResult.locator('details')).not.toHaveAttribute('open');
});
test('expired page removes its old data and offers explicit whole-search restart', async ({ page }) => {
  await mock(page, { many: true, expired: true }); await page.goto(share({ mode: 'train' }));
  await expect(page.locator('#coverage')).toContainText('SEARCH_EXPIRED');
  await expect(page.locator('#coverage')).toContainText('Risultati scaduti');
  await expect(page.locator('#trip-list article')).toHaveCount(1);
  await expect(page.locator('#search-status')).toContainText('Ricerca incompleta');
  await expect(page.getByRole('button', { name: 'Aggiorna ricerca' })).toBeEnabled();
});
test('empty success and rate-limit error have distinct states', async ({ page }) => {
  await mock(page, { empty: true }); await page.goto(share({ mode: 'bus' }));
  await expect(page.locator('#trip-list')).toContainText('Nessuna corsa trovata per questa tratta e data');
  await page.unrouteAll({ behavior: 'wait' }); await mock(page, { rate: true }); await page.goto(share({ mode: 'bus' }));
  await expect(page.locator('#trip-list')).toContainText('Non siamo riusciti a verificare tutti gli operatori');
  await expect(page.locator('#coverage')).toContainText('RATE_LIMITED');
  await expect(page.locator('#restart')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Cerca', exact: true })).toBeDisabled();
});
test('a new search ignores old responses and Back restores URL parameters', async ({ page }) => {
  let oldRoute: Route | undefined;
  await mock(page);
  await page.route('**/api/journeys?**', async route => {
    if (new URL(route.request().url()).searchParams.get('origin') === 'Vecchia') { oldRoute = route; return; }
    await route.fallback();
  });
  await page.goto(share({ mode: 'bus', origin: 'Vecchia' }));
  await expect.poll(() => !!oldRoute).toBe(true);
  await page.locator('#origin').fill('Roma'); await page.locator('#origin').press('Escape');
  await page.getByRole('button', { name: 'Cerca', exact: true }).click();
  await expect(page.locator('#search-status')).toContainText('Ricerca completata');
  await oldRoute!.fulfill({ json: snapshot([{ ...bus(), origin: { id: 'old', name: 'Vecchia risposta obsoleta' } }]) }).catch(() => {});
  await expect(page.locator('#trip-list')).not.toContainText('Vecchia risposta obsoleta');
  await expect(page.locator('#search-summary')).toContainText('Roma');
  await page.goBack();
  await expect(page.locator('#origin')).toHaveValue('Vecchia');
});
test('repeated submit does not duplicate an active search and invalid dates stay local', async ({ page }) => {
  let held: Route | undefined, journeyCalls = 0;
  await mock(page);
  await page.route('**/api/journeys?**', async route => { journeyCalls++; held = route; });
  await page.goto(share({ mode: 'bus' }));
  await expect.poll(() => !!held).toBe(true);
  await page.getByRole('button', { name: 'Cerca', exact: true }).click();
  expect(journeyCalls).toBe(1);
  await held!.fulfill({json:snapshot([bus()])});
  await expect(page.locator('#trip-list article')).toHaveCount(1);
  await page.locator('#date').fill('2026-11-04');
  await page.getByRole('button', { name: 'Cerca', exact: true }).click();
  expect(journeyCalls).toBe(1);
});

test('minimal total search and dark theme preserve the native Italo partner connection', async ({page}, testInfo) => {
  const requests=await mock(page,{connection:true}); await page.goto('/');
  await expect(page.getByRole('radio',{name:'Tutti',exact:true})).toBeChecked();
  await expect(page.locator('#search-form input[role=combobox]')).toHaveCount(2);
  expect(await page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  await page.locator('#origin').fill('Roma'); await page.locator('#origin').press('Escape');
  await page.locator('#destination').fill('Cosenza'); await page.locator('#destination').press('Escape');
  await page.locator('#date').fill('2027-01-15');
  await page.screenshot({path:`test-results/search-dark-${testInfo.project.name}.png`});
  await page.getByRole('button',{name:'Cerca',exact:true}).click();
  await expect(page.locator('#search-status')).toContainText('Ricerca completata');
  await expect(page.locator('#trip-list article')).toHaveCount(3);
  expect(requests.find(r=>r.pathname.endsWith('/train-journeys'))!.searchParams.get('origin')).toBe('trenitalia:Roma');
  const italo=page.locator('#trip-list article').filter({hasText:'Italo'});
  await italo.locator('summary').click();
  await expect(italo.locator('.legs')).toContainText('Italo · Treno 1000');
  await expect(italo.locator('.legs')).toContainText('Trenitalia · Treno 5000');
  await expect(italo.locator('.legs')).toContainText('Cambio: 20 min · Paola');
  await expect(italo.locator('.fare')).toContainText('22,60 EUR');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('fragment navigation preserves filters, details and focus without API requests', async ({ page }) => {
  const requests = await mock(page);
  await page.goto(share());
  await expect(page.locator('#search-status')).toContainText('Ricerca completata');
  const count = requests.length;
  await openFilters(page);
  const mode = page.locator('#filters [name=mode]');
  await mode.selectOption('train');
  await page.locator('#sort').selectOption('price');
  await page.locator('.trip summary').first().click();
  const pick = page.locator('a.suggestion').filter({ hasText: 'Economico' });
  const href = await pick.getAttribute('href');
  await pick.click();
  const target = page.locator('article:target');
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  await page.locator('a[href="#how"]').click();
  await expect(page.locator('#how summary')).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(url => url.hash === href);
  await expect(target).toBeFocused();
  await page.goForward();
  await expect(page.locator('#how summary')).toBeFocused();
  await page.locator('a.skip').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#results')).toBeFocused();
  await expect(mode).toHaveValue('train');
  await expect(page.locator('#sort')).toHaveValue('price');
  await expect(page.locator('.trip')).toHaveCount(2);
  await expect(page.locator('.trip details[open]')).toHaveCount(1);
  expect(requests).toHaveLength(count);
});

test('Back during cooldown restores the query and refresh waits for the real window', async ({ page }) => {
  const requests = await mock(page);
  await page.goto(share({ mode: 'bus' }));
  await expect(page.locator('.trip')).toHaveCount(1);
  await page.route(url => url.pathname === '/api/providers', route => route.fulfill({ status: 429, headers: { 'Retry-After': '4' }, json: { error: { code: 'RATE_LIMITED' } } }), { times: 1 });
  await page.locator('#origin').fill('Venezia');
  await page.getByRole('button', { name: 'Cerca', exact: true }).click();
  await expect(page.locator('#restart')).toBeDisabled();
  await page.goBack();
  await expect(page.locator('#origin')).toHaveValue('Roma');
  await expect(page.locator('#search-summary')).toContainText('Roma');
  await expect(page.locator('.trip')).toHaveCount(0);
  await expect(page.locator('#restart')).toBeDisabled();
  const before = requests.length;
  await page.clock.fastForward(5000);
  await expect(page.locator('#restart')).toBeEnabled();
  await expect(page.locator('#search-status')).toContainText('Ricerca sospesa');
  await expect(page.locator('#comparison')).toBeHidden({ timeout: 1000 });
  expect(requests).toHaveLength(before);
  await page.locator('#restart').click();
  await expect(page.locator('.trip')).toHaveCount(1);
  expect(requests.at(-1)?.searchParams.get('origin')).toBe('Roma');
});

test('keeps focus and creates each of 151 paged cards once', async ({ page }) => {
  await mock(page);
  const trips = Array.from({ length: 151 }, (_, index) => bus(index));
  let held: Route | undefined;
  await page.route('**/api/journeys?**', route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    if (offset === 50) { held = route; return; }
    return route.fulfill({ json: snapshot(trips, offset) });
  });
  await page.addInitScript(() => {
    let count = 0;
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && node.matches('article.trip')) count++;
      }
      document.documentElement.dataset.cards = String(count);
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(share({ mode: 'bus' }));
  await expect(page.locator('.trip')).toHaveCount(50);
  await page.locator('.trip summary').first().click();
  await page.locator('.coverage summary').click();
  await page.locator('.suggestion').first().focus();
  await expect.poll(() => !!held).toBe(true);
  await held!.fulfill({ json: snapshot(trips, 50) });
  await expect(page.locator('.trip')).toHaveCount(151);
  await expect(page.locator('.suggestion').first()).toBeFocused();
  await expect(page.locator('.coverage')).toHaveAttribute('open');
  await expect(page.locator('.trip details').first()).toHaveAttribute('open');
  await expect(page.locator('html')).toHaveAttribute('data-cards', '151');
});

test('filters survive rotation and long labels fit at 320px with readable booking controls', async ({ page }) => {
  await mock(page);
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto(share({ mode: 'bus', origin: 'Villafranca'.repeat(7) }));
  await expect(page.locator('.trip')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 844, height: 390 });
  const mode = page.locator('#filters [name=mode]');
  await expect(mode).toBeVisible();
  await mode.selectOption('bus');
  await page.setViewportSize({ width: 320, height: 680 });
  await openFilters(page);
  await expect(mode).toHaveValue('bus');
  const booking = page.locator('.booking');
  for (const action of ['normal', 'focus', 'hover']) {
    if (action === 'focus') await booking.focus();
    if (action === 'hover') await booking.hover();
    const contrast = await booking.evaluate(element => {
      const luminance = (color: string) => color.match(/\d+/g)!.slice(0, 3).map(Number).reduce((sum, channel, index) => {
        const c = channel / 255;
        return sum + [0.2126, 0.7152, 0.0722][index]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      }, 0);
      const style = getComputedStyle(element);
      const fg = luminance(style.color), bg = luminance(style.backgroundColor);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  }
});

test('autocomplete ignores late results after Tab, wraps from no selection and cancels on swap', async ({ page }) => {
  const requests = await mock(page);
  await page.goto('/');
  await page.getByText('Bus', { exact: true }).first().click();
  const field = page.locator('#origin');
  await field.fill('Ro');
  await field.press('Tab');
  await page.clock.fastForward(500);
  expect(requests).toHaveLength(0);
  let held: Route | undefined;
  await page.route('**/api/locations?**', route => { held = route; }, { times: 1 });
  await field.fill('Rom');
  await expect.poll(() => !!held).toBe(true);
  await field.press('Tab');
  await held!.fulfill({ json: railLocations('Roma') });
  await page.waitForLoadState('networkidle');
  await expect(field).toHaveAttribute('aria-expanded', 'false');
  await field.fill('Roma');
  await expect(page.locator('#origin-options [role=option]')).toHaveCount(2);
  await field.press('ArrowUp');
  await expect(field).toHaveAttribute('aria-activedescendant', 'origin-option-1');
  await field.press('ArrowDown');
  await field.press('Enter');
  await expect(field).toHaveValue('Roma');
  await field.fill('Roma T');
  await page.locator('[data-swap]').click();
  await page.clock.fastForward(500);
  await expect(field).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#destination')).toHaveValue('Roma T');
});
