/**
 * Talk to the voice engine in the terminal, with the real model and no phone. What the caller would hear is printed
 * as it streams, with voice changes, actions and timings.
 *
 *   npm run simulate                 # type as the caller
 *   npm run simulate -- --script     # play the demo call (double charge, refund approval, booking)
 *
 * Commands while typing: /approve, /decline (the owner's decision), /cut (interrupt the reply), /quit
 */
import { createInterface } from 'node:readline/promises';
import { ApprovalBroker } from '../src/actions/approvals.js';
import { OpenAIVoiceModel } from '../src/agents/model.js';
import { MemoryBackend } from '../demo/northgate/backend.js';
import { DEMO_BUSINESS } from '../demo/northgate/demo.js';
import { northgateWorkforce } from '../demo/northgate/workforce.js';
import { loadConfig } from '../src/config.js';
import { EventBus, type CallEvent } from '../src/events/events.js';
import type { OutboundMessage, RelaySocket, Setup } from '../src/telephony/twilio/protocol.js';
import { CallSession } from '../src/realtime/session.js';
import type { SmsSender } from '../src/lib/sms.js';

try {
  process.loadEnvFile?.('.env');
} catch {}
const config = loadConfig();
if (!config.OPENAI_API_KEY) {
  console.error('Set OPENAI_API_KEY first.');
  process.exit(1);
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
let voiceNames: Record<string, string> = {};

let speaking = false;
let lastTokenAt = 0;
const socket: RelaySocket = {
  send(m: OutboundMessage) {
    if (m.type === 'text') {
      if (!speaking && m.token) process.stdout.write(`${bold('  ◂ ')}`);
      speaking = true;
      lastTokenAt = Date.now();
      process.stdout.write(m.token);
      if (m.last) {
        process.stdout.write('\n');
        speaking = false;
      }
    } else if (m.type === 'config') {
      process.stdout.write(dim(`  [voice changes to ${voiceNames[String(m.language?.voice)] ?? m.language?.voice}]\n`));
    } else if (m.type === 'end') {
      process.stdout.write(dim(`  [call ends: ${m.handoffData}]\n`));
    }
  },
  close() {},
};

const events = new EventBus();
const approvals = new ApprovalBroker();
events.on('event', (e: CallEvent) => {
  if (e.kind === 'action') process.stdout.write(dim(`  · ${e.employee}: ${e.summary} → ${e.outcome} [${e.permission}]\n`));
  if (e.kind === 'approval.requested') process.stdout.write(dim(`  · owner asked: "${e.summary}" (type /approve or /decline)\n`));
  if (e.kind === 'turn.metrics') process.stdout.write(dim(`  · first word after ${e.firstWordMs} ms\n`));
  if (e.kind === 'sms') process.stdout.write(dim(`  · text to ${e.to}: ${e.body}\n`));
});

const sms: SmsSender = { send: async (to, body) => (events.publish({ kind: 'sms', to, body, sent: false }), { sent: false }) };
const workforce = northgateWorkforce({ backend: new MemoryBackend(DEMO_BUSINESS), sms, ownerPhone: '+447700900000', approvals });
voiceNames = Object.fromEntries(Object.values(workforce.employees).map((e) => [e.voice, e.name]));
const session = new CallSession('CA-sim', { workforce, model: new OpenAIVoiceModel(config), approvals, events, timing: { silenceMs: 10 * 60_000 } });

const from = process.argv.includes('--owner') ? '+447700900001' : process.argv.includes('--unknown') ? '+447700900999' : '+447700900123';
await session.attach(socket, { type: 'setup', sessionId: 'VX-sim', callSid: 'CA-sim', from, to: '+443330000000', customParameters: {} } as Setup);
console.log(bold(`\n  ◂ ${(session.history[0] as { content: string }).content}`));

const caller = (text: string) => {
  console.log(`  ▸ ${text}`);
  session.handle({ type: 'prompt', voicePrompt: text, last: true, lang: 'en-GB' } as never);
};
const idle = async (min = 400) => {
  await new Promise((r) => setTimeout(r, min));
  while ((session as unknown as { loop: unknown }).loop || Date.now() - lastTokenAt < 300) await new Promise((r) => setTimeout(r, 100));
};

if (process.argv.includes('--script')) {
  const lines: (string | (() => void))[] = [
    "Hi, yeah it's Jamie. I think I've been charged twice for the boiler repair last week.",
    'Jamie Taylor, B S 3 1 A B.',
    'Yes please, can you refund it?',
    () => {
      const a = approvals.list().find((x) => x.status === 'waiting');
      if (a) {
        console.log(dim('  · (the owner taps Approve)'));
        approvals.decide(a.id, 'approved', 'dashboard');
      }
    },
    'Brilliant. While I have you, can I book the annual boiler service?',
    'The first one is fine.',
    'Yes, that’s right.',
    "No, that's everything. Thanks!",
  ];
  for (const line of lines) {
    await idle();
    if (typeof line === 'function') {
      line();
      await idle(1_500);
    } else caller(line);
  }
  await idle(1_500);
  session.closed('simulation over');
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
for (;;) {
  const text = (await rl.question('')).trim();
  if (!text) continue;
  if (text === '/quit') break;
  if (text === '/approve' || text === '/decline') {
    const a = approvals.list().find((x) => x.status === 'waiting');
    if (a) approvals.decide(a.id, text === '/approve' ? 'approved' : 'declined', 'terminal');
    continue;
  }
  if (text === '/cut') {
    session.handle({ type: 'interrupt', utteranceUntilInterrupt: '', durationUntilInterruptMs: 0 } as never);
    continue;
  }
  caller(text);
}
session.closed('simulation over');
rl.close();
process.exit(0);
