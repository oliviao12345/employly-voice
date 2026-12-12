import type { ApprovalBroker } from '../approvals/broker.js';
import { ModelUnavailable, type HistoryItem, type ModelResult, type VoiceModel } from '../agent/model.js';
import type { BusinessBackend } from '../business/backend.js';
import type { EmployeeId } from '../business/types.js';
import type { EventBus } from '../lib/events.js';
import type { SmsSender } from '../lib/sms.js';
import { localParts, spokenDateTime, spokenPhone } from '../lib/spoken.js';
import { executeTool, newPolicyState, type ApprovalPort, type PolicyState } from '../policy/permissions.js';
import { EMPLOYEES, instructionsFor } from '../workforce/employees.js';
import { toolSpecsFor, type ToolContext, type ToolResult } from '../workforce/tools.js';
import type { InboundMessage, RelaySocket, Setup } from './protocol.js';
import { PhraseBuffer, speakingMs } from './speech.js';

export interface Timing {
  /** No words yet after this long: say a short acknowledgement so the line never feels dead. */
  fillerMs: number;
  /** Release buffered words after this long even without punctuation. */
  phraseFlushMs: number;
  /** Quiet for this long after we finish speaking: check the caller is still there. */
  silenceMs: number;
  /** How long a call waits for the owner before carrying on (the approval stays open). */
  approvalWaitMs: number;
  /** A slow action gets a holding line after this long, then every holdEveryMs. */
  firstHoldMs: number;
  holdEveryMs: number;
  /** Model steps per caller turn (each tool use is a step). */
  maxSteps: number;
  maxCallMs: number;
  /** Speaking pace, to estimate when the caller has heard the end of a reply. */
  wordsPerSecond: number;
  /** Time between answering and the greeting starting to play. */
  connectLeadMs: number;
}

export const DEFAULT_TIMING: Timing = {
  fillerMs: 1_400,
  phraseFlushMs: 300,
  silenceMs: 7_000,
  approvalWaitMs: 20_000,
  firstHoldMs: 2_500,
  holdEveryMs: 8_000,
  maxSteps: 6,
  maxCallMs: 15 * 60_000,
  wordsPerSecond: 2.6,
  connectLeadMs: 1_200,
};

export interface SessionDeps {
  backend: BusinessBackend;
  model: VoiceModel;
  approvals: ApprovalBroker;
  events: EventBus;
  sms: SmsSender;
  ownerPhone: string;
  /** Turns a finished call's transcript into a short summary for the owner (runs after the call). */
  summarise?: (transcript: string) => Promise<string>;
  timing?: Partial<Timing>;
  now?: () => Date;
}

type EndPlan = { kind: 'hangup'; reason: string } | { kind: 'transfer'; summary: string };

interface Turn {
  ac: AbortController;
  /** Text already sent to the voice during this step. */
  spoken: string;
  /** Set when Twilio reports the caller cut in: what they actually heard. */
  heard?: string;
  phase: 'thinking' | 'acting';
}

const FILLERS = ['Mm-hm.', 'Okay.', 'Right.', 'Sure.'];
const YES = /\b(yes|yeah|yep|correct|that's right|that is right|sure|please|fine|ok|okay)\b/i;

/** Caller speech can't impersonate the phone system: brackets and "Note:" are removed from what they say. */
export function sanitiseCallerText(text: string): string {
  return text.replace(/[[\]{}<>]/g, ' ').replace(/\bnote\s*:/gi, 'note').replace(/\s+/g, ' ').trim();
}

export function greetingFor(businessName: string, receptionistName: string, knownFirstName?: string | null): string {
  return knownFirstName
    ? `Hi, is that ${knownFirstName}? Thanks for calling ${businessName}, it's ${receptionistName}. How can I help?`
    : `Thanks for calling ${businessName}, ${receptionistName} speaking. How can I help?`;
}

/**
 * One phone call. The base logic for how every Employly employee talks on the phone:
 *
 * - streams the model's words to the voice in natural phrases as soon as they exist;
 * - when the caller cuts in, stops generating at once and remembers exactly what they heard;
 * - when the caller adds to what they said before we answered, merges it into one turn instead of answering twice;
 * - brings colleagues onto the call in their own voice, with a handover so the caller never repeats themselves;
 * - runs every action through the permission gate (verify, read back and confirm, owner approval, blocked);
 * - fills silences (a short acknowledgement while thinking, a holding line during slow work, a check-in when the
 *   caller goes quiet), and never leaves the caller in dead air when something fails.
 */
export class CallSession {
  readonly callSid: string;
  private socket: RelaySocket | null = null;
  private setup: Setup | null = null;
  readonly history: HistoryItem[] = [];
  active: EmployeeId = 'receptionist';
  verifiedCustomerId: string | null = null;
  readonly policy: PolicyState = newPolicyState();

  private callerQueue: string[] = [];
  private contextNotes: string[] = [];
  private triggerNotes: string[] = [];
  private turn: Turn | null = null;
  private loop: Promise<void> | null = null;
  private speakingUntil = 0;
  private lastCallerFinalAt = 0;
  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceStrikes = 0;
  private wrapUpTimer: NodeJS.Timeout | null = null;
  private endPlan: EndPlan | null = null;
  private fallback: { step: 'name' | 'number' | 'message'; name?: string; number?: string } | null = null;
  private pendingVoiceSwitch = false;
  private holdIndex = 0;
  /** Holding lines that fit what we're waiting for (e.g. the owner), instead of the employee's usual ones. */
  private holdLinesOverride: string[] | null = null;
  ended = false;
  readonly transcript: { who: string; text: string }[] = [];
  private timing: Timing;

  constructor(callSid: string, private deps: SessionDeps) {
    this.callSid = callSid;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
  }

  /** True while a Conversation Relay WebSocket is attached. */
  get connected() {
    return this.socket !== null;
  }

  private speech(text: string) {
    return speakingMs(text, this.timing.wordsPerSecond);
  }

  private get business() {
    return this.deps.backend.profile;
  }
  private get employee() {
    return EMPLOYEES[this.active];
  }
  private now() {
    return this.deps.now?.() ?? new Date();
  }
  private get callerPhone() {
    return this.setup?.from ?? '';
  }

  // ---------------------------------------------------------------- connection

  /** A new WebSocket for this call: the first one, a reconnect after a drop, or a return after a failed transfer. */
  async attach(socket: RelaySocket, setup: Setup) {
    const first = !this.setup;
    this.socket = socket;
    this.setup = setup;
    if (!first) {
      // Same call, new connection. If this is a return from a transfer nobody answered, pick the caller back up.
      if (setup.customParameters.resume === 'transfer_failed') {
        this.ended = false;
        this.endPlan = null;
        this.pendingVoiceSwitch = this.active !== 'receptionist';
        this.triggerNotes.push(`[Note: You tried to put the caller through to ${this.business.ownerName} but there was no answer. Apologise briefly, say ${this.business.ownerName} has their details, and offer to take a message or help with anything else.]`);
        this.schedule();
      }
      return;
    }
    const known = await this.deps.backend.findCustomerByPhone(setup.from).catch(() => null);
    const greeting = setup.customParameters.greeting || greetingFor(this.business.name, EMPLOYEES.receptionist.name, known?.firstName);
    this.history.push({ role: 'assistant', content: greeting });
    this.transcript.push({ who: EMPLOYEES.receptionist.name, text: greeting });
    this.speakingUntil = Date.now() + this.speech(greeting) + this.timing.connectLeadMs;
    this.contextNotes.push(
      `[Note: Call details. It is ${spokenDateTime(this.now().toISOString(), this.business.timezone)}. ` +
        (setup.from ? `The caller is phoning from ${spokenPhone(setup.from)}. ` : 'The caller’s number is withheld. ') +
        (known ? `That number belongs to customer ${known.name}, but they are not verified until verify_caller succeeds. ` : '') +
        `You greeted them with: "${greeting}"]`,
    );
    this.deps.events.publish({ kind: 'call.started', callSid: this.callSid, from: setup.from, knownCaller: known?.name });
    this.deps.events.publish({ kind: 'employee.said', callSid: this.callSid, employee: 'receptionist', name: EMPLOYEES.receptionist.name, text: greeting });
    this.wrapUpTimer = setTimeout(() => {
      this.triggerNotes.push('[Note: This call has run for a long time. Wrap up politely in your next reply and offer a call back.]');
      this.schedule();
      this.wrapUpTimer = setTimeout(() => this.finish({ kind: 'hangup', reason: 'maximum call length' }), 60_000).unref();
    }, this.timing.maxCallMs - 60_000).unref();
    this.startSilenceTimer();
  }

  handle(msg: InboundMessage) {
    if (this.ended && msg.type !== 'error') return;
    switch (msg.type) {
      case 'prompt':
        return this.onPrompt(msg.voicePrompt, msg.last);
      case 'interrupt':
        return this.onInterrupt(msg.utteranceUntilInterrupt);
      case 'dtmf':
        return this.onDtmf(msg.digit);
      case 'error':
        console.warn(`[relay ${this.callSid}] ${msg.description}`);
        this.deps.events.publish({ kind: 'relay.error', callSid: this.callSid, description: msg.description });
        return;
      default:
        return;
    }
  }

  /** The WebSocket closed. If we didn't end the call ourselves, Twilio may reconnect; keep the state. */
  detach(socket: RelaySocket) {
    if (this.socket === socket) this.socket = null;
  }

  // ---------------------------------------------------------------- caller events

  private onPrompt(text: string, last: boolean) {
    this.clearSilenceTimer();
    this.silenceStrikes = 0;
    if (!last) return; // partial: the caller is still talking
    const said = sanitiseCallerText(text);
    if (!said) return;
    this.lastCallerFinalAt = Date.now();
    this.policy.callerTurns++;
    this.transcript.push({ who: 'Caller', text: said });
    this.deps.events.publish({ kind: 'caller.said', callSid: this.callSid, text: said });
    if (this.fallback) {
      void this.continueFallback(said);
      return;
    }
    this.callerQueue.push(said);
    // The caller added to what they said before we answered: drop the half-made answer and answer both together.
    if (this.turn?.phase === 'thinking') this.turn.ac.abort();
    this.schedule();
  }

  private onInterrupt(heard: string) {
    this.clearSilenceTimer();
    this.speakingUntil = Date.now();
    if (this.turn) {
      this.turn.heard = heard;
      if (this.turn.phase === 'thinking') this.turn.ac.abort();
    } else if (heard.trim()) {
      this.contextNotes.push(`[Note: The caller cut you off. They only heard: "${heard.trim()}"]`);
    }
  }

  private onDtmf(digit: string) {
    this.clearSilenceTimer();
    this.silenceStrikes = 0;
    this.triggerNotes.push(digit === '0' ? '[Note: The caller pressed 0 to speak to a person. Offer to put them through now.]' : `[Note: The caller pressed ${digit} on their keypad.]`);
    if (this.turn?.phase === 'thinking') this.turn.ac.abort();
    this.schedule();
  }

  // ---------------------------------------------------------------- the turn loop

  private hasWork() {
    return !this.ended && !this.fallback && (this.callerQueue.length > 0 || this.triggerNotes.length > 0);
  }

  private schedule() {
    if (this.loop || !this.hasWork()) return;
    this.clearSilenceTimer();
    this.loop = (async () => {
      while (this.hasWork()) await this.runTurn();
    })()
      .catch((e) => console.error(`[session ${this.callSid}]`, e))
      .finally(() => {
        this.loop = null;
        if (this.hasWork()) this.schedule();
        else if (!this.ended && !this.fallback) this.startSilenceTimer();
      });
  }

  private async runTurn() {
    const triggeredByCaller = this.callerQueue.length > 0;
    const userText = [...this.contextNotes, ...this.triggerNotes, ...this.callerQueue].join('\n');
    const requeue = { context: [...this.contextNotes], triggers: [...this.triggerNotes], caller: [...this.callerQueue] };
    this.contextNotes = [];
    this.triggerNotes = [];
    this.callerQueue = [];
    const userIndex = this.history.length;
    this.history.push({ role: 'user', content: userText });
    // First-word time is measured from when the caller finished speaking (or, for a turn we start ourselves, from now).
    const turnStarted = triggeredByCaller && this.lastCallerFinalAt ? this.lastCallerFinalAt : Date.now();
    let firstWordAt = 0;

    for (let step = 0; step < this.timing.maxSteps && !this.ended; step++) {
      if (this.pendingVoiceSwitch) this.switchVoice();
      const turn: Turn = { ac: new AbortController(), spoken: '', phase: 'thinking' };
      this.turn = turn;
      const phrases = new PhraseBuffer();
      let flushTimer: NodeJS.Timeout | null = null;
      /** A reply has been started (tokens sent without last=true) and still needs closing. */
      let open = false;
      const send = (token: string, last: boolean) => {
        if (!token && !last) return;
        if (token && !firstWordAt) firstWordAt = Date.now();
        turn.spoken += token;
        open = !last;
        this.socket?.send({ type: 'text', token, last });
      };
      const filler =
        step === 0 && triggeredByCaller
          ? setTimeout(() => {
              if (turn.spoken || turn.ac.signal.aborted) return;
              send(FILLERS[Math.floor(Math.random() * FILLERS.length)]!, true);
              turn.spoken += ' ';
            }, this.timing.fillerMs)
          : null;

      let result: ModelResult;
      try {
        result = await this.deps.model.respond({
          instructions: instructionsFor(this.active, this.business),
          tools: toolSpecsFor(this.active),
          input: this.history,
          cacheKey: `${this.business.id}:${this.active}`,
          signal: turn.ac.signal,
          onText: (delta) => {
            for (const p of phrases.push(delta)) send(p, false);
            if (flushTimer) clearTimeout(flushTimer);
            flushTimer = setTimeout(() => send(phrases.flush(false), false), this.timing.phraseFlushMs);
          },
        });
      } catch (e) {
        if (filler) clearTimeout(filler);
        if (flushTimer) clearTimeout(flushTimer);
        this.turn = null;
        if (turn.ac.signal.aborted) {
          this.afterAbort(turn, step, userIndex, requeue);
          this.publishMetrics(turnStarted, firstWordAt, true);
          return;
        }
        console.error(`[session ${this.callSid}] model failed`, e instanceof Error ? e.message : e);
        this.startFallback(e instanceof ModelUnavailable ? 'model' : 'error');
        return;
      }
      if (filler) clearTimeout(filler);
      if (flushTimer) clearTimeout(flushTimer);
      const rest = phrases.flush(true);
      if (open || rest.trim()) send(rest, true);
      this.history.push(...result.outputItems);
      const said = turn.spoken.trim();
      if (said) {
        this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + this.speech(said);
        this.transcript.push({ who: this.employee.name, text: said });
        this.deps.events.publish({ kind: 'employee.said', callSid: this.callSid, employee: this.active, name: this.employee.name, text: said });
      }
      if (turn.heard !== undefined) this.contextNotes.push(`[Note: The caller cut you off. They only heard: "${turn.heard.trim()}"]`);

      if (!result.calls.length) {
        this.turn = null;
        this.publishMetrics(turnStarted, firstWordAt, turn.heard !== undefined);
        return;
      }

      // Act. Actions are never cancelled half-way: if the caller speaks meanwhile, we finish and then listen.
      turn.phase = 'acting';
      for (const call of result.calls) {
        const output = await this.withHoldLines(() => executeTool(call, this.toolContext(), this.policy, this.approvalPort()));
        this.history.push({ type: 'function_call_output', call_id: call.callId, output: JSON.stringify(output.result) });
        this.deps.events.publish({ kind: 'action', callSid: this.callSid, employee: this.employee.name, tool: call.name, summary: output.summary, permission: output.permission, outcome: output.outcome });
      }
      this.turn = null;
      if (this.endPlan) {
        await this.finish(this.endPlan);
        return;
      }
      if (this.callerQueue.length || this.triggerNotes.length) {
        // New input arrived while acting: the next turn answers it together with these results.
        this.publishMetrics(turnStarted, firstWordAt, false);
        return;
      }
    }
    this.publishMetrics(turnStarted, firstWordAt, false);
  }

  private afterAbort(turn: Turn, step: number, userIndex: number, requeue: { context: string[]; triggers: string[]; caller: string[] }) {
    const said = turn.spoken.trim();
    if (said) {
      // Part of the answer reached the caller: keep exactly that, and note how much they heard.
      this.history.push({ role: 'assistant', content: said });
      this.transcript.push({ who: this.employee.name, text: said });
      this.deps.events.publish({ kind: 'employee.said', callSid: this.callSid, employee: this.active, name: this.employee.name, text: said, interruptedAt: turn.heard });
      if (turn.heard !== undefined) this.contextNotes.push(`[Note: The caller cut you off. They only heard: "${turn.heard.trim()}"]`);
    } else if (step === 0) {
      // Nothing was said yet: take the question back so it's answered together with what the caller just added.
      this.history.splice(userIndex);
      this.contextNotes = [...requeue.context, ...this.contextNotes];
      this.triggerNotes = [...requeue.triggers, ...this.triggerNotes];
      this.callerQueue = [...requeue.caller, ...this.callerQueue];
    }
  }

  private publishMetrics(startedAt: number, firstWordAt: number, interrupted: boolean) {
    if (!firstWordAt) return;
    this.deps.events.publish({ kind: 'turn.metrics', callSid: this.callSid, firstWordMs: firstWordAt - startedAt, totalMs: Date.now() - startedAt, interrupted });
  }

  /** Say something outside the model (filler, holding line, fallback). */
  private say(text: string) {
    if (!this.socket || this.ended) return;
    this.socket.send({ type: 'text', token: text, last: true });
    this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + this.speech(text);
    this.transcript.push({ who: this.employee.name, text });
    this.deps.events.publish({ kind: 'employee.said', callSid: this.callSid, employee: this.active, name: this.employee.name, text });
  }

  private async withHoldLines<T>(work: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const hold = () => {
      // Never talk over ourselves: wait until the last thing said has finished.
      if (Date.now() >= this.speakingUntil) {
        const lines = this.holdLinesOverride ?? this.employee.holdLines;
        this.say(lines[this.holdIndex++ % lines.length]!);
      }
      timer = setTimeout(hold, this.timing.holdEveryMs);
    };
    timer = setTimeout(hold, this.timing.firstHoldMs);
    try {
      return await work();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- colleagues and voices

  private switchVoice() {
    this.pendingVoiceSwitch = false;
    // A voice change applies to the next text sent, so it goes between replies (Twilio dynamic configuration).
    this.socket?.send({ type: 'config', language: { ttsProvider: 'ElevenLabs', voice: this.business.voices[this.active] } });
  }

  private handoff(to: EmployeeId, note: string) {
    this.active = to;
    this.pendingVoiceSwitch = true;
    const e = EMPLOYEES[to];
    this.contextNotes.push(`[Note: Handover to you, ${e.name}: ${note}]`);
    this.deps.events.publish({ kind: 'employee.joined', callSid: this.callSid, employee: to, name: e.name, title: e.title, note });
  }

  // ---------------------------------------------------------------- actions

  private toolContext(): ToolContext {
    return {
      business: this.business,
      backend: this.deps.backend,
      callSid: this.callSid,
      callerPhone: this.callerPhone,
      activeEmployee: this.active,
      verifiedCustomerId: this.verifiedCustomerId,
      setVerifiedCustomer: (id) => {
        this.verifiedCustomerId = id;
      },
      handoff: (to, note) => this.handoff(to, note),
      endCall: (reason) => {
        this.endPlan = { kind: 'hangup', reason };
      },
      transferToOwner: (summary) => {
        if (!this.deps.ownerPhone) return { willTry: false, reason: `There's no number set up for ${this.business.ownerName}.` };
        const { weekday, hour } = localParts(this.now(), this.business.timezone);
        const h = this.business.transferHours;
        if (!h.days.includes(weekday) || hour < h.start || hour >= h.end) return { willTry: false, reason: `${this.business.ownerName} isn't available right now (outside working hours).` };
        this.endPlan = { kind: 'transfer', summary };
        return { willTry: true };
      },
      sendSms: (to, body) => this.deps.sms.send(to, body, this.callSid),
      notifyOwner: (body) => (this.deps.ownerPhone ? this.deps.sms.send(this.deps.ownerPhone, body, this.callSid) : Promise.resolve({ sent: false })),
    };
  }

  private approvalPort(): ApprovalPort {
    return {
      request: async (summary, runLater) => {
        const approval = this.deps.approvals.create({ callSid: this.callSid, employee: this.employee.name, summary });
        this.deps.events.publish({ kind: 'approval.requested', callSid: this.callSid, id: approval.id, code: approval.code, summary, employee: this.employee.name });
        if (this.deps.ownerPhone) {
          await this.deps.sms.send(this.deps.ownerPhone, `${this.business.name}: ${this.employee.name} (${this.employee.title}) asks: ${summary}. Reply YES ${approval.code} or NO ${approval.code}.`, this.callSid);
        }
        const owner = this.business.ownerName;
        this.holdLinesOverride = [`Still waiting to hear back from ${owner}.`, `${owner}'s got the request, bear with me.`];
        const decision = await this.deps.approvals.wait(approval.id, this.timing.approvalWaitMs).finally(() => {
          this.holdLinesOverride = null;
        });
        if (decision === 'pending') {
          this.deps.approvals.onDecided(approval.id, (d) => void this.lateDecision(summary, d, runLater));
        }
        return { status: decision, code: approval.code };
      },
    };
  }

  /** The owner decided after the call moved on: tell the caller now, or by text if they've hung up. */
  private async lateDecision(summary: string, decision: 'approved' | 'declined', runLater: () => Promise<ToolResult>) {
    const result = decision === 'approved' ? await runLater() : null;
    const ok = decision === 'approved' && result?.ok !== false;
    if (!this.ended) {
      this.triggerNotes.push(
        ok
          ? `[Note: ${this.business.ownerName} has just approved: ${summary}. It's done. Tell the caller now, briefly.]`
          : decision === 'approved'
            ? `[Note: ${this.business.ownerName} approved "${summary}" but it failed: ${String(result?.error ?? 'unknown error')}. Apologise and offer a call back.]`
            : `[Note: ${this.business.ownerName} has declined: ${summary}. Tell the caller kindly that ${this.business.ownerName} will be in touch.]`,
      );
      // If the caller is mid-reply, this is picked up straight after; if the line is quiet, we speak up now.
      this.schedule();
    } else if (this.callerPhone) {
      await this.deps.sms.send(
        this.callerPhone,
        ok ? `${this.business.name}: good news, ${this.business.ownerName} has approved this: ${summary}.` : `${this.business.name}: ${this.business.ownerName} will be in touch about your request.`,
        this.callSid,
      );
    }
  }

  // ---------------------------------------------------------------- silence, endings, failures

  private startSilenceTimer() {
    this.clearSilenceTimer();
    if (this.ended || this.fallback) return;
    const wait = Math.max(0, this.speakingUntil - Date.now()) + this.timing.silenceMs;
    this.silenceTimer = setTimeout(() => {
      if (this.loop || this.ended) return;
      this.silenceStrikes++;
      if (this.silenceStrikes === 1) {
        this.say('Are you still there?');
        this.startSilenceTimer();
      } else {
        this.say(`I'll let you go. Call back any time. Goodbye.`);
        void this.finish({ kind: 'hangup', reason: 'caller went quiet' });
      }
    }, wait).unref();
  }

  private clearSilenceTimer() {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private startFallback(_why: string) {
    // The model is unavailable. Don't leave the caller in silence: take a message the old-fashioned way.
    this.fallback = { step: 'name' };
    this.say(`Sorry, I'm having a problem on my side. I'll make sure ${this.business.ownerName} gets your message. Can I take your name?`);
  }

  private async continueFallback(said: string) {
    const f = this.fallback!;
    if (f.step === 'name') {
      f.name = said.replace(/^(it's|this is|my name is|i'm)\s+/i, '');
      f.step = 'number';
      this.say(this.callerPhone ? `Thanks. Is the number you're calling from the best one to reach you on?` : `Thanks. What's the best number to call you back on?`);
    } else if (f.step === 'number') {
      const digits = said.replace(/\D/g, '');
      f.number = digits.length >= 7 ? digits : YES.test(said) || !digits ? this.callerPhone : digits;
      f.step = 'message';
      this.say('And what would you like me to pass on?');
    } else {
      const m = await this.deps.backend.takeMessage({ name: f.name ?? 'Caller', callbackNumber: f.number || this.callerPhone, message: said, urgent: false }).catch(() => null);
      if (this.deps.ownerPhone) await this.deps.sms.send(this.deps.ownerPhone, `Message from ${f.name} (${f.number || this.callerPhone}): ${said}`, this.callSid);
      this.say(m ? `Got it. ${this.business.ownerName} will call you back as soon as possible. Thanks for calling, goodbye.` : `Thanks. ${this.business.ownerName} will call you back. Goodbye.`);
      await this.finish({ kind: 'hangup', reason: 'message taken (fallback)' });
    }
  }

  /** End the call or hand it to a person, after whatever we're saying has been heard. */
  private async finish(plan: EndPlan) {
    if (this.ended) return;
    this.ended = true;
    this.endPlan = null;
    this.clearSilenceTimer();
    if (this.wrapUpTimer) clearTimeout(this.wrapUpTimer);
    if (plan.kind === 'transfer' && this.deps.ownerPhone) {
      await this.deps.sms.send(this.deps.ownerPhone, `Call coming through from ${this.callerPhone || 'a withheld number'}: ${plan.summary}`, this.callSid);
    }
    // Hang up (or hand over) only once the goodbye has been heard. Nothing else waits on this.
    const wait = Math.min(Math.max(0, this.speakingUntil - Date.now()), 12_000);
    const handoffData = plan.kind === 'transfer' ? { action: 'transfer', summary: plan.summary } : { action: 'hangup', reason: plan.reason };
    setTimeout(() => {
      this.socket?.send({ type: 'end', handoffData: JSON.stringify(handoffData) });
      this.deps.events.publish({ kind: 'call.ended', callSid: this.callSid, reason: plan.kind === 'transfer' ? 'transferred to the owner' : plan.reason });
      if (plan.kind === 'hangup') void this.summarise();
    }, wait);
  }

  /** Called when Twilio reports the call is over (caller hung up, or the transfer finished). */
  closed(reason: string) {
    this.clearSilenceTimer();
    if (this.wrapUpTimer) clearTimeout(this.wrapUpTimer);
    this.turn?.ac.abort();
    if (!this.ended) {
      this.ended = true;
      this.deps.events.publish({ kind: 'call.ended', callSid: this.callSid, reason });
      void this.summarise();
    }
  }

  private summarised = false;
  private async summarise() {
    if (this.summarised || !this.deps.summarise || this.transcript.length < 2) return;
    this.summarised = true;
    try {
      const text = this.transcript.map((t) => `${t.who}: ${t.text}`).join('\n');
      const summary = await this.deps.summarise(text);
      this.deps.events.publish({ kind: 'call.summary', callSid: this.callSid, summary });
      if (this.deps.ownerPhone) await this.deps.sms.send(this.deps.ownerPhone, `Call summary: ${summary}`, this.callSid);
    } catch (e) {
      console.warn(`[session ${this.callSid}] summary failed`, e instanceof Error ? e.message : e);
    }
  }
}

/** Live calls by CallSid, so a reconnect or a failed transfer finds the same conversation. */
export class SessionRegistry {
  private sessions = new Map<string, { session: CallSession; touched: number }>();

  getOrCreate(callSid: string, create: () => CallSession): CallSession {
    const hit = this.sessions.get(callSid);
    if (hit) {
      hit.touched = Date.now();
      return hit.session;
    }
    const session = create();
    this.sessions.set(callSid, { session, touched: Date.now() });
    this.sweep();
    return session;
  }

  get(callSid: string) {
    return this.sessions.get(callSid)?.session;
  }

  /** Forget finished calls after an hour (in-memory only: a restart loses them). */
  private sweep() {
    const cutoff = Date.now() - 60 * 60_000;
    for (const [sid, s] of this.sessions) if (s.session.ended && s.touched < cutoff) this.sessions.delete(sid);
  }
}
