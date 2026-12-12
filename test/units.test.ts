import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApprovalBroker } from '../src/actions/approvals.js';
import { parametersFor } from '../src/actions/gateway.js';
import { MemoryBackend, zonedIso } from '../demo/northgate/backend.js';
import { DEMO_BUSINESS } from '../demo/northgate/demo.js';
import { northgateWorkforce } from '../demo/northgate/workforce.js';
import { elevenLabsVoice } from '../src/lib/voice.js';
import { numberToWords, spokenDateTime, spokenInvoiceNumber, spokenMoney, spokenPhone, spokenTime } from '../src/lib/spoken.js';
import { RepeatGuard } from '../src/agents/model.js';
import { parseInbound } from '../src/telephony/twilio/protocol.js';
import { PhraseBuffer, cleanForSpeech } from '../src/realtime/speech.js';
import { conversationRelayTwiml } from '../src/telephony/twilio/twiml.js';

describe('spoken English', () => {
  it('numbers, money and times', () => {
    assert.equal(numberToWords(180), 'one hundred and eighty');
    assert.equal(numberToWords(2200), 'two thousand two hundred');
    assert.equal(numberToWords(1005), 'one thousand and five');
    assert.equal(spokenMoney(18000), 'one hundred and eighty pounds');
    assert.equal(spokenMoney(8950), 'eighty-nine pounds fifty');
    assert.equal(spokenMoney(0), 'free');
    assert.equal(spokenTime(10, 30), 'half past ten in the morning');
    assert.equal(spokenTime(15, 30), 'half past three in the afternoon');
    assert.equal(spokenTime(12, 0), 'midday');
    assert.equal(spokenPhone('+447700900123'), '0 7 7 0 0, 9 0 0, 1 2 3');
    assert.equal(spokenInvoiceNumber('INV-1042'), 'ten forty-two');
    assert.equal(spokenInvoiceNumber('INV-2005'), 'twenty oh five');
  });

  it('dates in the business time zone', () => {
    const iso = zonedIso('2026-12-15', 10, 30, 'Europe/London');
    assert.equal(iso, '2026-12-15T10:30:00.000Z');
    assert.equal(spokenDateTime(iso, 'Europe/London'), 'Tuesday the fifteenth of December at half past ten in the morning');
    assert.equal(zonedIso('2026-07-15', 10, 30, 'Europe/London'), '2026-07-15T09:30:00.000Z', 'summer time');
  });
});

describe('speech shaping', () => {
  it('releases whole phrases, not fragments', () => {
    const b = new PhraseBuffer();
    const out: string[] = [];
    for (const t of ['Sure', ',', ' I', ' can', ' help', ' with', ' that', '.', ' What', "'s", ' your', ' postcode', '?']) out.push(...b.push(t));
    out.push(b.flush(true));
    assert.deepEqual(out.filter(Boolean), ['Sure, I can help with that. ', "What's your postcode?"]);
  });

  it('cleans what a voice cannot say', () => {
    assert.equal(cleanForSpeech('**Great** – see [here]'), 'Great, see here');
    assert.equal(cleanForSpeech('Done 👍'), 'Done ');
  });
});

describe('voices', () => {
  it('sets ElevenLabs stability for a natural, steady voice', () => {
    assert.equal(elevenLabsVoice('Xb7hH8MSUJpSbSDYk0k2'), 'Xb7hH8MSUJpSbSDYk0k2-v4-0.45_0.8');
    assert.equal(elevenLabsVoice('Xb7hH8MSUJpSbSDYk0k2', { stability: 0.9 }), 'Xb7hH8MSUJpSbSDYk0k2-v4-0.9_0.8');
    assert.throws(() => elevenLabsVoice('nope'));
    for (const v of Object.values(DEMO_BUSINESS.voices)) assert.match(v, /^[A-Za-z0-9]{20}-v4-0\.45_0\.8$/);
    assert.equal(new Set(Object.values(DEMO_BUSINESS.voices)).size, DEMO_BUSINESS.team.length, 'every employee sounds different');
  });
});

describe('TwiML', () => {
  it('connects to Conversation Relay with natural-conversation settings, escaped', () => {
    const x = conversationRelayTwiml({ relayUrl: 'wss://x.test/relay', actionUrl: 'https://x.test/a', voice: DEMO_BUSINESS.voices.receptionist, hints: DEMO_BUSINESS.speechHints, greeting: 'Hi & "welcome"', parameters: { greeting: 'Hi & "welcome"' }, turnDetection: true, echoFiltering: true });
    assert.match(x, /<Connect action="https:\/\/x.test\/a"><ConversationRelay url="wss:\/\/x.test\/relay"/);
    assert.match(x, /welcomeGreeting="Hi &amp; &quot;welcome&quot;"/);
    for (const a of ['ttsProvider="ElevenLabs"', 'transcriptionProvider="Deepgram"', 'interruptSensitivity="medium"', 'turnDetection="true"', 'dtmfDetection="true"', 'applicationReconnect="true"', 'echoPromptFiltering="true"']) assert.ok(x.includes(a), a);
    assert.match(x, /<Parameter name="greeting" value="Hi &amp; &quot;welcome&quot;"\/>/);
  });
});

describe('protocol', () => {
  it('parses Twilio messages and ignores junk', () => {
    assert.equal(parseInbound('{"type":"prompt","voicePrompt":"hi","last":true,"lang":"en-GB"}')?.type, 'prompt');
    assert.equal(parseInbound('{"type":"interrupt","utteranceUntilInterrupt":"We have","durationUntilInterruptMs":400}')?.type, 'interrupt');
    assert.equal(parseInbound('not json'), null);
    assert.equal(parseInbound('{"type":"mystery"}'), null);
  });
});

describe('approvals', () => {
  it('reads the owner’s text replies', () => {
    assert.deepEqual(ApprovalBroker.parseReply('YES 4821'), { decision: 'approved', code: '4821' });
    assert.deepEqual(ApprovalBroker.parseReply('no 4821'), { decision: 'declined', code: '4821' });
    assert.deepEqual(ApprovalBroker.parseReply('Approve - 4821'), { decision: 'approved', code: '4821' });
    assert.equal(ApprovalBroker.parseReply('maybe later'), null);
  });

  it('decides once', () => {
    const b = new ApprovalBroker();
    const a = b.create({ callSid: 'CA1', employee: 'Sam', summary: 'Refund' });
    assert.ok(b.decide(a.code, 'approved', 'sms'));
    assert.equal(b.decide(a.id, 'declined', 'dashboard'), null);
  });
});

describe('business data', () => {
  it('verifies callers by name and postcode, forgivingly', async () => {
    const b = new MemoryBackend(DEMO_BUSINESS);
    assert.equal((await b.verifyCustomer('jamie taylor', 'bs31ab'))?.id, 'c1');
    assert.equal((await b.verifyCustomer('Taylor', 'BS3 1AB'))?.id, 'c1');
    assert.equal(await b.verifyCustomer('Jamie Taylor', 'BA1 2CD'), null);
  });

  it('spots the double charge', async () => {
    const b = new MemoryBackend(DEMO_BUSINESS);
    const [inv] = await b.invoicesFor('c1');
    assert.equal(inv!.duplicatePayments.length, 1);
    assert.equal(inv!.balancePence, -18000);
  });

  it('never offers Sunday or a taken slot', async () => {
    const b = new MemoryBackend(DEMO_BUSINESS);
    const slots = await b.findSlots('boiler-service', { partOfDay: 'any' });
    assert.equal(slots.length, 3);
    for (const s of slots) assert.equal(/Sunday/.test(s.spoken), false);
  });
});

describe('tools', () => {
  it('every action has a strict schema OpenAI accepts', () => {
    const w = northgateWorkforce({ backend: new MemoryBackend(DEMO_BUSINESS), sms: { send: async () => ({ sent: false }) }, ownerPhone: '', approvals: new ApprovalBroker() });
    for (const t of w.tools) {
      const p = parametersFor(t) as { type: string; additionalProperties: boolean; required?: string[]; properties: Record<string, unknown> };
      assert.equal(p.type, 'object', t.name);
      assert.equal(p.additionalProperties, false, t.name);
      assert.deepEqual([...(p.required ?? [])].sort(), Object.keys(p.properties).sort(), `${t.name}: every property required`);
    }
  });
});

describe('repeat guard', () => {
  const run = (messages: string[][]) => {
    let out = '';
    const g = new RepeatGuard((t) => (out += t));
    const dropped: boolean[] = [];
    for (const m of messages) {
      g.startMessage();
      for (const d of m) g.delta(d);
      dropped.push(g.endMessage());
    }
    return { out, dropped };
  };
  it('drops a message that repeats an earlier one word for word', () => {
    const r = run([['Let me ', 'check that.'], ['Let me ', 'check that.']]);
    assert.equal(r.out, 'Let me check that.');
    assert.deepEqual(r.dropped, [false, true]);
  });
  it('keeps a second message that says something new, without losing its start', () => {
    const r = run([['Let me check that.'], ['Let me ', 'see, yes.']]);
    assert.equal(r.out, 'Let me check that.Let me see, yes.');
    assert.deepEqual(r.dropped, [false, false]);
  });
});
