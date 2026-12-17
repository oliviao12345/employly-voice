import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alternativesWithin, estimateEvent, hireFee, longDate, pounds, SEEDED_DATES, viewingSlots, viewingText } from '../demo/northmere/rules.js';

test('hire fees follow the stored weekday prices', () => {
  assert.equal(hireFee('2027-06-12'), 600_000); // Saturday
  assert.equal(hireFee('2027-06-13'), 350_000); // Sunday
  assert.equal(hireFee('2027-06-11'), 450_000); // Friday
  assert.equal(hireFee('2027-06-14'), 300_000); // Monday
  assert.equal(longDate('2027-06-19'), 'Saturday 19 June 2027');
  assert.equal(pounds(7_650_050), '£76,500.50');
});

test('seeded diary', () => {
  assert.equal(SEEDED_DATES['2027-06-12'], 'booked');
  for (const d of ['2027-06-13', '2027-06-19', '2027-06-25']) assert.equal(SEEDED_DATES[d], 'available');
});

test('an estimate adds hire, catering and drinks per guest, and the 25% deposit', () => {
  const e = estimateEvent({ date: '2027-06-19', guests: 100, catering: 'premium', drinksReception: true });
  assert.ok(e.ok);
  // 6,000 + 100 x 110 + 100 x 18 = 18,800
  assert.equal(e.total, 1_880_000);
  assert.equal(e.deposit, 470_000);
  assert.deepEqual(e.review, []);
});

test('classic catering on a Sunday with no drinks', () => {
  const e = estimateEvent({ date: '2027-06-13', guests: 80, catering: 'classic', drinksReception: false });
  assert.ok(e.ok);
  assert.equal(e.total, 350_000 + 80 * 7_500);
});

test('over capacity, bad dates and outside caterers are handled honestly', () => {
  assert.ok(!estimateEvent({ date: '2027-06-19', guests: 151, catering: 'classic', drinksReception: false }).ok);
  assert.ok(!estimateEvent({ date: '2027-02-30', guests: 50, catering: 'classic', drinksReception: false }).ok);
  assert.ok(!estimateEvent({ date: '2027-06-19', guests: 100, eveningGuests: 201, catering: 'classic', drinksReception: false }).ok);
  assert.ok(!estimateEvent({ date: '2027-06-19', guests: 100, eveningGuests: 60, catering: 'classic', drinksReception: false }).ok);
  const e = estimateEvent({ date: '2027-06-19', guests: 100, catering: 'external', drinksReception: false });
  assert.ok(e.ok && e.review.length === 1 && e.total === 600_000);
});

test('alternatives stay within the budget and change as little as possible', () => {
  const alts = alternativesWithin({ budget: 1_500_000, guests: 100, catering: 'premium', drinksReception: true, wantedDate: '2027-06-19', availableDates: ['2027-06-13', '2027-06-19', '2027-06-25'] });
  assert.ok(alts.length > 0);
  for (const a of alts) assert.ok(a.total <= 1_500_000);
  // Sunday 13 June is cheaper: premium without the drinks reception (3,500 + 11,000 = 14,500) fits; the guest count is never cut when something else can.
  assert.ok(alts.every((a) => a.guests === 100));
  assert.ok(alts.some((a) => a.date === '2027-06-13' && a.catering === 'premium' && !a.drinksReception));
  assert.ok(alts[0]!.changes.length <= alts[alts.length - 1]!.changes.length);
  // With a very small budget only a smaller guest count can work.
  const small = alternativesWithin({ budget: 800_000, guests: 100, catering: 'classic', drinksReception: false, availableDates: ['2027-06-13'] });
  assert.ok(small.length > 0 && small.every((a) => a.guests < 100));
  assert.deepEqual(alternativesWithin({ budget: 100_000, guests: 100, catering: 'classic', drinksReception: false, availableDates: ['2027-06-13'] }), []);
});

test('viewings roll forward and always include the seeded ones', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const slots = viewingSlots(now);
  assert.ok(slots.length > 100);
  assert.ok(slots.every((s) => !s.startsWith('2026-12-17')));
  assert.ok(slots.includes('2027-02-18T14:00'));
  assert.ok(slots.includes('2027-02-20T11:00'));
  assert.ok(!slots.some((s) => s.startsWith('2026-12-25')));
  assert.equal(viewingText('2027-02-18T14:00'), 'Thursday 18 February at 2pm');
  // After the seeded date has passed it is gone.
  assert.ok(!viewingSlots(Date.parse('2027-02-19T09:00:00Z')).includes('2027-02-18T14:00'));
});
