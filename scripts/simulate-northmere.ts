/** Text-only call with Amelia at Northmere House, using the real model and the in-memory diary. `npm run simulate:northmere` */
import { ApprovalBroker } from '../src/actions/approvals.js';
import { OpenAIVoiceModel } from '../src/agents/model.js';
import { loadConfig } from '../src/config.js';
import { EventBus, type CallEvent } from '../src/events/events.js';
import { CallSession } from '../src/realtime/session.js';
import type { RelaySocket, Setup } from '../src/telephony/twilio/protocol.js';
import { NorthmereBackend, northmereWorkforce } from '../demo/northmere/tools.js';

try { process.loadEnvFile?.('.env'); } catch {}
const config = loadConfig();
if (!config.OPENAI_API_KEY) { console.error('Set OPENAI_API_KEY first.'); process.exit(1); }
let last = 0;
const socket: RelaySocket = {
  send(m) { if (m.type === 'text') { last = Date.now(); process.stdout.write(m.token); if (m.last) process.stdout.write('\n'); } },
  close() {},
};
const events = new EventBus();
events.on('event', (e: CallEvent) => { if (e.kind === 'action') console.log(`  · ${e.summary} → ${JSON.stringify(e.outcome).slice(0, 160)}`); });
const backend = new NorthmereBackend();
backend.now = () => Date.parse('2026-12-17T12:00:00Z');
const workforce = northmereWorkforce(backend, { send: async () => ({ sent: false }) });
const approvals = new ApprovalBroker();
const session = new CallSession('CA-sim', { workforce, model: new OpenAIVoiceModel(config), approvals, events, timing: { silenceMs: 10 * 60_000 } });
await session.attach(socket, { type: 'setup', sessionId: 'VX', callSid: 'CA-sim', from: '+447700900123', to: '+443330000000', customParameters: {} } as Setup);
console.log(`\n◂ ${(session.history[0] as { content: string }).content}`);
const idle = async () => { await new Promise((r) => setTimeout(r, 400)); while ((session as unknown as { loop: unknown }).loop || Date.now() - last < 300) await new Promise((r) => setTimeout(r, 100)); };
const say = async (t: string) => { console.log(`▸ ${t}`); session.handle({ type: 'prompt', voicePrompt: t, last: true, lang: 'en-GB' } as never); await idle(); };
await idle();
await say("Hi, we're getting married and thinking of the twelfth of June next year, about a hundred and twenty guests.");
await say('Oh, that one is taken? Okay, what about the nineteenth then.');
await say('Sorry, I meant seventy guests not a hundred and twenty. Premium catering and the drinks reception. What would that come to?');
await say('Hmm, our budget is more like ten thousand. Any chance of a discount?');
await say('Fair enough. Can we do a viewing? Thursday the eighteenth of February at two works.');
await say('Yes, my name is Sam Taylor.');
await say('Yes please, that is right.');
await say('Can you text me the confirmation? Also, can we bring our own caterer and have fireworks?');
await say('Yes please, text it.');
await say("No that's everything, thanks!");
await new Promise((r) => setTimeout(r, 1500));
console.log('\nViewings:', [...backend.viewings.values()].length, 'Leads:', backend.leads.size, 'Follow-ups:', backend.followUps.map((f) => f.reason));
session.closed('done'); process.exit(0);
