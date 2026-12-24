import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rulesFor, VOICE_RULES } from '../src/agents/instructions.js';
import { CLOSING_GOODBYE } from '../src/realtime/session.js';
import { reply, say, settle, sleep, startCall } from './helpers.js';

test('a stand-up never asks "anything else?" before ending; other calls still do', () => {
  const standup = rulesFor('standup', 'Sam');
  assert.match(standup, /team stand-up led by the owner/);
  assert.doesNotMatch(standup, /Never hang up first/);
  assert.match(rulesFor('internal', 'Sam'), /Never hang up first/);
  assert.match(VOICE_RULES, /Never hang up first/);
});

test('the owner hands the floor to a colleague, who answers next in their own voice with the note', async () => {
  const { session, model, socket, workforce } = await startCall([reply('Two posts went out yesterday.')]);
  const other = Object.keys(workforce.employees).find((id) => id !== workforce.first)!;
  assert.equal(session.floor('nobody'), false);
  assert.equal(session.floor(other), true);
  session.note('Your record: two posts.');
  say(session, 'Over to you.');
  await settle(session);
  assert.equal(session.active, other);
  assert.equal(model.requests[0]!.instructions, workforce.instructionsFor(other));
  const asked = String((model.requests[0]!.input.at(-1) as { content: string }).content);
  assert.match(asked, /You are now /);
  assert.match(asked, /Your record: two posts\./);
  assert.ok(socket.sent.some((m) => m.type === 'config'));
  session.closed('done');
});

test('in a stand-up, wrapping up ends the call with the goodbye and no "anything else?"', async () => {
  const { session, socket } = await startCall([reply('', [{ name: 'end_call', args: { reason: 'done' } }])], { ownerEnds: true });
  say(session, 'Right, I had better get going, speak later.');
  await settle(session);
  await sleep(2500);
  assert.ok(socket.spoken().includes(CLOSING_GOODBYE) || /goodbye/i.test(socket.spoken()));
  assert.doesNotMatch(socket.spoken(), /anything else/i);
  assert.ok(socket.sent.some((m) => m.type === 'end'));
});
