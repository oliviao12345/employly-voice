import { ApprovalBroker } from '../src/actions/approvals.js';
import type { FunctionCall, ModelRequest, ModelResult, VoiceModel } from '../src/agents/model.js';
import { ModelUnavailable } from '../src/agents/model.js';
import { EventBus, type StampedEvent } from '../src/events/events.js';
import type { SmsSender } from '../src/lib/sms.js';
import type { Workforce } from '../src/orchestration/types.js';
import { CallSession, type Timing } from '../src/realtime/session.js';
import type { OutboundMessage, RelaySocket, Setup } from '../src/telephony/twilio/protocol.js';
import { MemoryBackend } from '../demo/northgate/backend.js';
import { DEMO_BUSINESS } from '../demo/northgate/demo.js';
import { northgateWorkforce } from '../demo/northgate/workforce.js';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Step = (req: ModelRequest) => Promise<ModelResult>;

/** Streams `text` word by word (with a delay per word), then returns the given function calls. */
export function reply(text: string, calls: { name: string; args: Record<string, unknown> }[] = [], perWordMs = 2): Step {
  return async (req) => {
    let said = '';
    for (const w of text.match(/\S+\s*/g) ?? []) {
      if (req.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      await sleep(perWordMs);
      if (req.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      said += w;
      req.onText(w);
    }
    const fc: FunctionCall[] = calls.map((c, i) => ({ callId: `call_${Math.random().toString(36).slice(2)}_${i}`, name: c.name, arguments: JSON.stringify(c.args) }));
    return {
      text: said,
      calls: fc,
      outputItems: [
        ...(said ? [{ role: 'assistant' as const, content: said }] : []),
        ...fc.map((c) => ({ type: 'function_call' as const, call_id: c.callId, name: c.name, arguments: c.arguments })),
      ],
    };
  };
}

export const fail: Step = async () => {
  throw new ModelUnavailable('down');
};

/** A scripted model: each request takes the next step. Records every request it saw. */
export class ScriptedModel implements VoiceModel {
  requests: ModelRequest[] = [];
  constructor(private steps: Step[]) {}
  push(...steps: Step[]) {
    this.steps.push(...steps);
  }
  async respond(req: ModelRequest) {
    this.requests.push({ ...req, input: structuredClone(req.input) });
    const step = this.steps.shift();
    if (!step) return { text: '', calls: [], outputItems: [] };
    return step(req);
  }
}

export class FakeSocket implements RelaySocket {
  sent: OutboundMessage[] = [];
  closed = false;
  send(m: OutboundMessage) {
    this.sent.push(m);
  }
  close() {
    this.closed = true;
  }
  /** Everything spoken, joined. */
  spoken() {
    return this.sent.filter((m): m is Extract<OutboundMessage, { type: 'text' }> => m.type === 'text').map((m) => m.token).join('');
  }
}

export class FakeSms implements SmsSender {
  sent: { to: string; body: string }[] = [];
  async send(to: string, body: string) {
    this.sent.push({ to, body });
    return { sent: true };
  }
}

export const FAST: Partial<Timing> = { fillerMs: 10_000, phraseFlushMs: 5, silenceMs: 60_000, patienceMs: 0, settleMs: 0, approvalWaitMs: 200, firstHoldMs: 10_000, holdEveryMs: 10_000, wordsPerSecond: 1_000, connectLeadMs: 0, verifyWaitMs: 300, consultMs: 2_000 };

export function setupMessage(from = '+447700900999', extra: Partial<Setup> = {}): Setup {
  return { type: 'setup', sessionId: 'VX1', callSid: 'CA1', from, to: '+443330000000', customParameters: {}, ...extra } as Setup;
}

export async function startCall(steps: Step[], opts: { from?: string; timing?: Partial<Timing>; ownerPhone?: string; tweak?: (w: Workforce) => void; ownerEnds?: boolean } = {}) {
  const model = new ScriptedModel(steps);
  const socket = new FakeSocket();
  const sms = new FakeSms();
  const events = new EventBus();
  const approvals = new ApprovalBroker();
  const backend = new MemoryBackend(DEMO_BUSINESS);
  const workforce = northgateWorkforce({ backend, sms, ownerPhone: opts.ownerPhone ?? '+447700900000', approvals });
  opts.tweak?.(workforce);
  const seen: StampedEvent[] = [];
  events.on('event', (e: StampedEvent) => seen.push(e));
  const session = new CallSession('CA1', { workforce, model, approvals, events, ownerEnds: opts.ownerEnds, timing: { ...FAST, ...opts.timing } });
  await session.attach(socket, setupMessage(opts.from));
  return { session, model, socket, sms, events, seen, approvals, backend, workforce };
}

export const say = (session: CallSession, text: string) => session.handle({ type: 'prompt', voicePrompt: text, last: true } as never);

/** Waits until the session has nothing in flight. */
export async function settle(session: CallSession, ms = 2_000) {
  const start = Date.now();
  await sleep(5);
  while (Date.now() - start < ms) {
    const s = session as unknown as { loop: unknown; patienceTimer: unknown };
    if (!s.loop && !s.patienceTimer) return;
    await sleep(5);
  }
  throw new Error('session did not settle');
}

export function toolOutputs(model: ScriptedModel, index = -1) {
  const req = model.requests.at(index)!;
  return req.input.filter((i): i is { type: 'function_call_output'; call_id: string; output: string } => (i as { type?: string }).type === 'function_call_output').map((o) => JSON.parse(o.output));
}
