/** What went wrong on the owner's test call of 30 December 2026, replayed. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readAnswer } from '../src/actions/gateway.js';
import { rulesFor } from '../src/agents/instructions.js';
import { tool } from '../src/orchestration/types.js';
import { z } from 'zod';
import { reply, say, settle, sleep, startCall, toolOutputs } from './helpers.js';

const heard = (socket: { spoken(): string }) => socket.spoken();

describe('a yes is a yes', () => {
  it('reads clear answers, and treats corrections as no', () => {
    for (const s of ['Yes, please.', 'Yeah', 'That’s right', 'Go ahead', 'Yes, no problem', 'ok book it', 'Perfect, do it', 'Yes, that’s it']) assert.equal(readAnswer(s), true, s);
    for (const s of ['No. No. No. Sam. Oh, new.', 'Wait, pause', 'Yes but make it three', 'Actually the fourth', 'That’s not right', 'Don’t book it']) assert.equal(readAnswer(s), false, s);
    for (const s of ['sam@example.com', 'That’s it. Thank you.', 'Is that ok?', 'Thursday', 'Hello']) assert.equal(readAnswer(s), undefined, s);
  });

  async function booking(extra: { precheck?: () => { ok: false; error: string } | null } = {}) {
    let booked = 0;
    const call = await startCall([], {
      tweak: (w) => {
        w.tools.push(tool({ name: 'book_it', description: 'Book.', schema: z.strictObject({ email: z.string() }), permission: 'confirm', precheck: extra.precheck, describe: (a) => `Book for ${a.email}`, run: async () => { booked++; return { ok: true }; } }));
        w.employees.receptionist!.tools.push('book_it');
      },
    });
    const turn = async (said: string, email = 'a@b.com') => {
      call.model.push(reply('', [{ name: 'book_it', args: { email } }]), reply('Is that right?'));
      say(call.session, said);
      await settle(call.session);
      return toolOutputs(call.model).at(-1);
    };
    return { ...call, turn, booked: () => booked };
  }

  it('never acts after a no, even if the model tries', async () => {
    const c = await booking();
    assert.equal((await c.turn('Book me a viewing')).status, 'needs_caller_confirmation');
    assert.equal((await c.turn('No. No. No. Sam. Oh, new.')).status, 'needs_caller_confirmation');
    assert.equal((await c.turn('S, A, M at example dot com')).status, 'needs_caller_confirmation');
    assert.equal(c.booked(), 0);
    assert.equal((await c.turn('Yes, that’s right')).ok, true);
    assert.equal(c.booked(), 1);
  });

  it('asks again when a detail changes, however it is answered', async () => {
    const c = await booking();
    await c.turn('Book me a viewing', 'a@b.com');
    assert.equal((await c.turn('Yes', 'c@d.com')).status, 'needs_caller_confirmation');
    assert.equal(c.booked(), 0);
  });

  it('a yes to a corrected read-back never lets the old details through', async () => {
    const c = await booking();
    await c.turn('Email it to me', 'old@b.com');
    c.model.push(reply('Got it, so new at b dot com?'));
    say(c.session, 'No, it’s new.');
    await settle(c.session);
    assert.equal((await c.turn('Yes, that is right', 'old@b.com')).status, 'needs_caller_confirmation');
    assert.equal(c.booked(), 0);
  });

  it('says it can’t be done before asking for a yes', async () => {
    const c = await booking({ precheck: () => ({ ok: false, error: 'already_booked' }) });
    assert.equal((await c.turn('Book me a viewing')).error, 'already_booked');
  });

  it('remembers the answer across a reconnect', async () => {
    const { session } = await startCall([reply('Sure.')]);
    say(session, 'No, not that one');
    await settle(session);
    assert.deepEqual(session.snapshot()!.answer, { turn: 1, yes: false });
  });
});

describe('manners and repeats', () => {
  it('only warns about language when the phone system says so', () => {
    const rules = rulesFor('phone');
    assert.match(rules, /only when a note from the phone system says/);
    assert.match(rules, /Without that note, never mention their language or manners/);
    assert.doesNotMatch(rulesFor('internal'), /foul language/i);
  });

  it('does not chase a yes after “anything else?”, even when the reply began with “Yes”', async () => {
    const { session, socket } = await startCall([reply('Yes, sorry, I meant allergies too. Is there anything else I can help with?')], { timing: { silenceMs: 10_000, confirmNudgeMs: 20 } });
    say(session, 'What do you mean and allergies?');
    await settle(session);
    await sleep(2_000);
    assert.doesNotMatch(heard(socket), /Was that a yes/);
  });

  it('does not ask twice after quietly saving a note', async () => {
    const { session, model, socket } = await startCall([reply('May I have your name?', [{ name: 'note_it', args: {} }]), reply('And your name, please?')], {
      tweak: (w) => {
        w.tools.push(tool({ name: 'note_it', description: 'Note.', schema: z.strictObject({}), permission: 'auto', quiet: true, describe: () => 'Note', run: async () => ({ ok: true }) }));
        w.employees.receptionist!.tools.push('note_it');
      },
    });
    say(session, 'I want a wedding');
    await settle(session);
    assert.equal(model.requests.length, 1);
    assert.doesNotMatch(heard(socket), /And your name/);
  });
});

describe('letting the caller finish', () => {
  it('answers a paused sentence once, with all of it', async () => {
    const { session, model } = await startCall([reply('Lovely. May I have your name?')], { timing: { settleMs: 150 } });
    say(session, 'I’m actually wanting to look into having a wedding at your venue.');
    await sleep(60);
    say(session, 'I’m thinking potentially May 26. Oh, sorry, May 27.');
    await settle(session);
    assert.equal(model.requests.length, 1);
  });

  it('gives time when asked for it, and answers short replies at once', async () => {
    const { session } = await startCall([reply('Of course.'), reply('Great.')], { timing: { settleMs: 100 } });
    const patience = (s: string) => (session as unknown as { patienceFor(s: string): number }).patienceFor(s);
    assert.equal(patience('Yes, please. We’ll wait until I finish.') > 0, true);
    assert.equal(patience('No, I haven’t finished yet'), 300);
    assert.equal(patience('Classic.'), 0);
    assert.equal(patience('Do you have the third of March free please?'), 0);
  });
});
