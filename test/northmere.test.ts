import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NorthmereBackend, northmereTools } from '../demo/northmere/tools.js';

const ctx = { callSid: 'CA1', callerPhone: '+447700900123' } as never;
const sms = { send: async () => ({ sent: false }) } as never;
const run = async (b: NorthmereBackend, name: string, args: unknown) => {
  const t = northmereTools(b, sms).find((x) => x.name === name)!;
  return (await t.run(t.schema.parse(args), ctx)) as Record<string, unknown>;
};

describe('Northmere House actions', () => {
  it('knows the diary and never guesses a date', async () => {
    const b = new NorthmereBackend();
    assert.equal((await run(b, 'check_date', { date: '2027-06-12' })).status, 'booked');
    assert.equal((await run(b, 'check_date', { date: '2027-06-19' })).status, 'available');
    assert.equal((await run(b, 'check_date', { date: '2027-07-03' })).status, 'not_in_the_diary');
  });
  it('works prices out from the stored rates', async () => {
    const r = await run(new NorthmereBackend(), 'estimate_cost', { date: '2027-06-19', guests: 100, catering: 'premium', drinks_reception: true, evening_guests: 0 });
    assert.equal(r.total, '£18,800');
    assert.equal(r.deposit_to_secure, '£4,700');
  });
  it('warns when an estimate is for a booked date, and quotes the evening capacity', async () => {
    const b = new NorthmereBackend();
    const booked = await run(b, 'estimate_cost', { date: '2027-06-12', guests: 50, catering: 'classic', drinks_reception: false, evening_guests: 0 });
    assert.equal(booked.date_status, 'booked');
    assert.ok(booked.warning);
    assert.equal((await run(b, 'estimate_cost', { date: '2027-06-19', guests: 120, catering: 'classic', drinks_reception: false, evening_guests: 200 })).ok, true);
    assert.equal((await run(b, 'estimate_cost', { date: '2027-06-19', guests: 120, catering: 'classic', drinks_reception: false, evening_guests: 201 })).ok, false);
  });
  it('books a viewing once and refuses a second for the same caller', async () => {
    const b = new NorthmereBackend();
    b.now = () => Date.parse('2026-12-17T12:00:00Z');
    assert.equal((await run(b, 'book_viewing', { start: '2027-02-18T14:00', name: 'Sam' })).ok, true);
    assert.equal((await run(b, 'book_viewing', { start: '2027-02-18T14:00', name: 'Sam' })).ok, true);
    assert.equal((await run(b, 'book_viewing', { start: '2027-02-20T11:00', name: 'Sam' })).ok, false);
    assert.equal(b.viewings.size, 1);
  });
  it('reads a viewing time however it was typed and refuses nonsense', async () => {
    const b = new NorthmereBackend();
    b.now = () => Date.parse('2026-12-17T12:00:00Z');
    assert.equal((await run(b, 'book_viewing', { start: 'sometime', name: 'Sam' })).ok, false);
    assert.equal((await run(b, 'book_viewing', { start: '2027-02-18 14:00:00', name: 'Sam' })).ok, true);
    const l = await run(b, 'list_viewing_times', { from_date: '2027-02-20' });
    assert.ok((l.times as { start: string }[]).some((x) => x.start === '2027-02-20T11:00'));
  });
  it('says so when a text cannot be sent', async () => {
    const b = new NorthmereBackend();
    b.now = () => Date.parse('2026-12-17T12:00:00Z');
    await run(b, 'book_viewing', { start: '2027-02-18T14:00', name: 'Sam' });
    assert.equal((await run(b, 'send_confirmation_sms', {})).ok, false);
  });
});
