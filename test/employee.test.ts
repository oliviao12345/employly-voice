import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundaries, defineEmployee, rulesFor, VOICE_RULES } from '../src/index.js';

const base = { id: 'events_manager', name: 'James', title: 'Events Manager', remit: 'takes event enquiries', persona: 'Calm.', voice: 'v', tools: ['end_call', 'end_call'] };

test('defineEmployee fills defaults and removes duplicate actions', () => {
  const e = defineEmployee(base, ['end_call']);
  assert.equal(e.available, true);
  assert.deepEqual(e.tools, ['end_call']);
  assert.ok(e.holdLines.length);
});

test('defineEmployee refuses unknown actions and a remit with no limits', () => {
  assert.throws(() => defineEmployee({ ...base, tools: ['launch_rocket'] }, ['end_call']), /do not exist/);
  assert.throws(() => defineEmployee({ ...base, can: ['book viewings'] }, ['end_call']), /cannot/);
});

test('internal calls speak to the owner and keep the same manners', () => {
  const r = rulesFor('internal', 'Olivia');
  assert.match(r, /with Olivia, the owner/);
  assert.match(r, /Never hang up first/);
  assert.match(r, /Never invent prices/);
  assert.doesNotMatch(r, /foul language/);
  assert.equal(rulesFor('phone'), VOICE_RULES);
});

test('boundaries state the remit and where the rest goes', () => {
  const t = boundaries(defineEmployee({ ...base, can: ['book viewings'], cannot: ['agree discounts'], passesTo: 'my manager decides' }, ['end_call']));
  assert.match(t, /You can: book viewings/);
  assert.match(t, /You cannot: agree discounts/);
  assert.match(t, /my manager decides/);
  assert.equal(boundaries(defineEmployee(base, ['end_call'])), '');
});
