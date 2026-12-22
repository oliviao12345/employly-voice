import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { CallSession } from '../src/realtime/session.js';
import { reply, say, settle, sleep, startCall } from './helpers.js';

const open: CallSession[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.closed('test over');
});
async function call(...args: Parameters<typeof startCall>) {
  const c = await startCall(...args);
  open.push(c.session);
  return c;
}
const ended = (socket: { sent: { type: string }[] }) => socket.sent.some((m) => m.type === 'end');
const texts = (input: unknown[]) => input.filter((i) => (i as { role?: string }).role === 'user').map((i) => String((i as { content: unknown }).content)).join('\n');
const END = [{ name: 'end_call', args: { reason: 'done' } }];

describe('never hanging up first', () => {
  it('end_call before the caller says goodbye does nothing', async () => {
    const { session, socket } = await call([reply('Anything else?', END)]);
    say(session, 'what are your opening hours');
    await settle(session);
    await sleep(300);
    assert.equal(ended(socket), false);
  });

  it('a goodbye followed by a new question is not a goodbye', async () => {
    const { session, socket } = await call([reply('Of course.'), reply('Let me check.', END)]);
    say(session, 'bye for now');
    await settle(session);
    say(session, 'actually one more thing, do you do weekends');
    await settle(session);
    await sleep(300);
    assert.equal(ended(socket), false);
  });

  for (const phrase of ['bye', 'Goodbye!', 'ok bye bye', 'thanks, take care', 'speak soon', 'see you on Tuesday', 'no', "no, that's all thanks", 'nothing else, thank you', "I'm all good"]) {
    it(`"${phrase}" after "anything else?" lets the call end`, async () => {
      const { session, socket } = await call([reply('Is there anything else I can help with?'), reply('Lovely to talk to you. Goodbye.', END)]);
      say(session, 'what are your opening hours');
      await settle(session);
      say(session, phrase);
      await settle(session);
      await sleep(1_400);
      assert.equal(ended(socket), true);
    });
  }

  it('a goodbye before "anything else?" was asked does not end the call', async () => {
    const { session, socket } = await call([reply('Bye now.', END)]);
    say(session, 'bye');
    await settle(session);
    await sleep(300);
    assert.equal(ended(socket), false);
  });

  for (const phrase of ['yes', 'ok', 'no, can you also book Friday', "that's great, one more thing"]) {
    it(`"${phrase}" after "anything else?" keeps the call open`, async () => {
      const { session, socket } = await call([reply('Is there anything else I can help with?'), reply('Sure.', END)]);
      say(session, 'what are your opening hours');
      await settle(session);
      say(session, phrase);
      await settle(session);
      await sleep(300);
      assert.equal(ended(socket), false);
    });
  }

  for (const phrase of ['by the way, do you do weddings', 'can you bypass the queue', 'I want to buy it']) {
    it(`"${phrase}" is not a goodbye`, async () => {
      const { session, socket } = await call([reply('Sure.', END)]);
      say(session, phrase);
      await settle(session);
      await sleep(300);
      assert.equal(ended(socket), false);
    });
  }

  it('half-heard speech does not count as a goodbye', async () => {
    const { session, socket } = await call([reply('Sure.', END)]);
    session.handle({ type: 'prompt', voicePrompt: 'goodbye', last: false } as never);
    say(session, 'tell me about prices');
    await settle(session);
    await sleep(300);
    assert.equal(ended(socket), false);
  });
});

describe('foul language', () => {
  it('the first time the employee is told to warn, and cannot hang up', async () => {
    const { session, socket, model } = await call([reply('Please keep it respectful.', END)]);
    say(session, 'this is bullshit');
    await settle(session);
    await sleep(300);
    assert.match(texts(model.requests[0]!.input), /foul language/);
    assert.match(texts(model.requests[0]!.input), /warn them/);
    assert.equal(ended(socket), false);
  });

  it('the second time the employee is told to disconnect, and can', async () => {
    const { session, socket, model } = await call([reply('I will keep helping.'), reply('I am sorry, I will have to end the call now. Goodbye.', END)]);
    say(session, 'you are a useless twat');
    await settle(session);
    say(session, 'fuck off then');
    await settle(session);
    await sleep(1_400);
    assert.match(texts(model.requests[1]!.input), /end the call now/);
    assert.equal(ended(socket), true);
  });

  it('ordinary words that contain a rude one are not flagged', async () => {
    const { session, model } = await call([reply('Right.')]);
    say(session, 'we are in Scunthorpe near the Penistone class and the shiitake farm');
    await settle(session);
    assert.doesNotMatch(texts(model.requests[0]!.input), /foul language/);
  });

  it('a polite caller is never warned', async () => {
    const { session, model } = await call([reply('Happy to help.')]);
    say(session, 'hello, could I ask about a booking please');
    await settle(session);
    assert.doesNotMatch(texts(model.requests[0]!.input), /foul language/);
  });
});
