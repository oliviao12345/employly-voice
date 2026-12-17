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
await say("Hi, er, I'm after a venue, maybe for a wedding, maybe just a big party, not sure yet.");
await say("Actually it's a wedding. Next June. The twelfth. No wait, the nineteenth. Or the thirteenth, which is the Sunday?");
await say("How much is Sunday for a hundred and fifty? Actually make that eighty. No, a hundred. With premium food. Or the classic, whichever is cheaper.");
await say("Hang on, do we even need the drinks thing? Include it. No, leave it out.");
await say("Okay I think we want Saturday the nineteenth after all. Can we book it now?");
await say("Right, can I at least see the place? Thursday the eighteenth of February at two. Actually, make it the twentieth, at eleven.");
await say("Sam Taylor. S A M. Yes. Wait, no, put it under Jordan Reyes. My email is jordan dot reyes at example dot com.");
await say("Yes, that's right. Actually cancel, I've changed my mind, forget the viewing.");
await say("Sorry, ignore that, keep the viewing. Bye!");
await new Promise((r) => setTimeout(r, 1500));
console.log('\nViewings:', [...backend.viewings.values()].length, 'Leads:', backend.leads.size, 'Follow-ups:', backend.followUps.map((f) => f.reason));
session.closed('done'); process.exit(0);
