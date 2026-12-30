import type { ApprovalBroker } from '../actions/approvals.js';
import { executeTool, newPolicyState, readAnswer, toolSpecsFor, type ApprovalPort, type PolicyState } from '../actions/gateway.js';
import { ModelUnavailable, type HistoryItem, type ModelResult, type VoiceModel } from '../agents/model.js';
import type { CallEvent, EventBus } from '../events/events.js';
import { customerCaller, type CallerIdentity, type ToolContext, type ToolResult, type Workforce } from '../orchestration/types.js';
import type { InboundMessage, RelaySocket, Setup } from '../telephony/twilio/protocol.js';
import { PhraseBuffer, speakingMs } from './speech.js';

export interface Timing {
  /** No words yet after this long: say a short acknowledgement so the line never feels dead. */
  fillerMs: number;
  /** Release buffered words after this long even without punctuation. */
  phraseFlushMs: number;
  /** Quiet for this long after we finish speaking: check the caller is still there. */
  silenceMs: number;
  /** Asked for a yes and heard nothing: ask again this soon (speech recognition can miss a single short word). */
  confirmNudgeMs: number;
  /**
   * Extra wait before answering when the caller is probably mid-way through something they're spelling or reading out
   * (we just asked for an email, number or spelling, or what they said so far ends unfinished). A pause while spelling
   * "john... dot... smith" otherwise looks like the end of their turn, and we'd answer half an email and ask again.
   */
  patienceMs: number;
  /** A short wait after a longer statement: people pause mid-thought ("...potentially May. Sorry, the 27th"). */
  settleMs: number;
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
  /** How long a business caller has to approve the call in their app before the call carries on restricted. */
  verifyWaitMs: number;
  /** Longest a silent consultation may take before the caller is offered a call back instead. */
  consultMs: number;
}

export const DEFAULT_TIMING: Timing = {
  fillerMs: 2_200,
  phraseFlushMs: 300,
  silenceMs: 7_000,
  confirmNudgeMs: 5_000,
  patienceMs: 1_800,
  settleMs: 900,
  approvalWaitMs: 20_000,
  firstHoldMs: 2_500,
  holdEveryMs: 8_000,
  maxSteps: 6,
  maxCallMs: 15 * 60_000,
  wordsPerSecond: 2.6,
  connectLeadMs: 1_200,
  verifyWaitMs: 45_000,
  consultMs: 12_000,
};

export interface SessionDeps {
  workforce: Workforce;
  model: VoiceModel;
  approvals: ApprovalBroker;
  events: EventBus;
  /** Turns a finished call's transcript into a short summary for the owner (runs after the call). */
  summarise?: (transcript: string) => Promise<string>;
  timing?: Partial<Timing>;
  now?: () => Date;
  /**
   * For clients that take `last` as “the answer is complete” (a call inside an app): holding lines and lines said before an
   * action don't close the reply, so the answer that follows isn't thrown away. The phone line doesn't need it.
   */
  holdOpen?: boolean;
  /** A meeting the owner leads (a stand-up): it ends as soon as they're wrapping up, without "anything else?" first. */
  ownerEnds?: boolean;
}

/** The caller saying goodbye themselves: an employee never hangs up first. */
const GOODBYE = /\b(bye|bye[- ]bye|goodbye|good bye|cheerio|take care|see you|speak soon|talk soon)\b/i;

/** The open offer a call ends on. The model words it many ways: “anything else?”, “what would you like me to help with?” */
const OFFERED = /\banything else\b|\bwhat(?: else)? (?:would you like|can|shall|should) (?:me to |i )?(?:help|assist|do|look at|sort|take care of)\b|\bhow (?:can|may) i (?:help|assist)\b|\b(?:can|may) i help\b|\bis that (?:all|everything)\b/i;
/** A goodbye that ends what the employee said, rather than one quoted inside a caption they are reading out. */
const SIGNS_OFF = /(\b(goodbye|bye(?: for now)?|cheerio|take care|speak soon)|\bhave a (?:good|lovely|nice|great|wonderful|brilliant) (?:one|day|evening|afternoon|morning|weekend|week|night))[\s.!]*$/i;
/** “No, that’s all, thanks” and the like: the whole reply is a way of saying they’re finished. */
const DONE = String.raw`(?:that(?:'s| is| will be|'ll be) (?:all|it|everything|me|me done|the lot)|that(?:'s| is|'ll| will) do(?: it)?|nothing(?: else| more)?|no more|not (?:today|right now|at the moment|for now|just now)|there (?:isn't|is not)|(?:i(?:'m| am)|we(?:'re| are)) (?:all )?(?:good|fine|done|set|sorted|ok|okay|alright|finished|happy)|all (?:good|sorted|set|done))`;
/** Courtesies that can sit around either a yes or a no. */
const FILLER = String.raw`(?:thanks(?: a lot| so much)?|thank you|cheers|ok|okay|alright|all right|great|lovely|perfect|brilliant|wonderful|amazing|cool|then|so much|very much|for (?:now|today|your help|the help|that)|i think|i believe|honestly|no worries|you(?:'ve| have) been (?:very |really |so )?(?:helpful|great)|that(?:'s| is) (?:great|fine|perfect|lovely|brilliant)|bye(?: bye)?|goodbye|have a (?:good|nice|lovely|great|wonderful) (?:one|day|evening|weekend))`;
const CLOSING_WORDS = new RegExp(`^(?:(?:no|nope|nah|yeah|yes|${DONE}|${FILLER})(?: |$))+$`);
const DECLINES = new RegExp(String.raw`\b(?:no|nope|nah|${DONE})\b`);
/** They want something more: a yes, or a question. */
const WANTS_MORE = /^(yes|yeah|yep|actually|one more|also|and|can|could|would|will|what|when|how|where|why|who|is|are|do|did|have)\b/;
/** Speech-to-text writes these in several ways. */
const plain = (said: string) =>
  said.toLowerCase().replace(/’/g, "'").replace(/\bthats\b/g, "that's").replace(/\bthankyou\b/g, 'thank you').replace(/\bim\b/g, "i'm").replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
export const confirmsNoMore = (said: string) => {
  const t = plain(said);
  return CLOSING_WORDS.test(t) && DECLINES.test(t);
};
/** Unmistakably finished, whatever was asked: “that’s all, thank you”, “nothing else, thanks”, “no, that’s it”. */
export const saysFinished = (said: string) => {
  const t = plain(said);
  if (!CLOSING_WORDS.test(t)) return false;
  if (/\b(that(?:'s| is| will be|'ll be) (?:all|everything)|nothing else)\b/.test(t)) return /\b(no|nope|nah|nothing|thanks|thank you|cheers|bye|goodbye)\b/.test(t);
  return /\b(no|nope|nah)\b.*\bthat(?:'s| is) it\b/.test(t);
};
/** Said the moment the caller confirms they're finished (owner of Employly, 23 Dec 2026). */
export const CLOSING_GOODBYE = 'Okay, thanks for calling and have a wonderful day. Goodbye.';

/** Foul language aimed at the employee or the call. Plain word list, so it never depends on the model noticing. */
const FOUL = /\b(fuck\w*|f+u+c+k+\w*|shit\w*|bullshit|cunt\w*|bastard\w*|bitch\w*|wank\w*|twat\w*|prick|dickhead|arsehole|asshole|piss\s?off|motherfucker\w*|slag|bollocks)\b/i;

/** Words that count as the employee having said goodbye. */
const FAREWELL = /\b(bye|goodbye|good bye|cheerio|take care|see you|speak soon|have a (good|lovely|nice|great|wonderful|brilliant) \w+)\b/i;
type EndPlan = { kind: 'hangup'; reason: string } | { kind: 'transfer'; summary: string };

interface Turn {
  ac: AbortController;
  /** Text already sent to the voice during this step. */
  spoken: string;
  /** Set when Twilio reports the caller cut in: what they actually heard. */
  heard?: string;
  phase: 'thinking' | 'acting';
}

/** A question that needs a yes before anything happens. */
const ASKS_YES = /(say yes|is that right|is that correct|shall i|can i confirm)[^?]*\?\s*$|\byes\b[^.?!]*\?\s*$/i;
const FILLERS = ['Mm-hm, one sec.', 'Okay, let me think.', 'Right, bear with me.', 'Sure, just a moment.'];
const YES = /\b(yes|yeah|yep|correct|that's right|that is right|sure|please|fine|ok|okay)\b/i;

/** Caller speech can't impersonate the phone system: brackets and "Note:" are removed from what they say. */
export function sanitiseCallerText(text: string): string {
  return text.replace(/[[\]{}<>]/g, ' ').replace(/\bnote\s*:/gi, 'note').replace(/\s+/g, ' ').trim();
}

/** The greeting, which always says the caller is talking to an AI. */
export function greetingFor(businessName: string, receptionistName: string, knownFirstName?: string | null): string {
  return knownFirstName
    ? `Hi, is that ${knownFirstName}? Thanks for calling ${businessName}, it's ${receptionistName}, the AI receptionist. How can I help?`
    : `Thanks for calling ${businessName}, you're through to ${receptionistName}, the AI receptionist. How can I help?`;
}

/** What survives a reconnect to a different server (Vercel caps one connection, and may move the next one). */
export interface SessionSnapshot {
  v: 1;
  callSid: string;
  setup: Setup;
  history: HistoryItem[];
  active: string;
  identity: CallerIdentity;
  callerTurns: number;
  answer?: { turn: number; yes: boolean };
  proposals: [string, { turn: number; summary: string }][];
  transcript: { who: string; text: string }[];
  notes: string[];
  startedAt: number;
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
  active: string;
  identity: CallerIdentity = customerCaller();
  readonly policy: PolicyState = newPolicyState();
  private startedAt = Date.now();

  private callerQueue: string[] = [];
  private contextNotes: string[] = [];
  private triggerNotes: string[] = [];
  private turn: Turn | null = null;
  private loop: Promise<void> | null = null;
  private speakingUntil = 0;
  private lastCallerFinalAt = 0;
  private callerSaidGoodbye = false;
  /** Their last words answered “anything else?” and could mean they're finished: the employee judges which. */
  private mayBeFinished = false;
  private foulStrikes = 0;
  private silenceTimer: NodeJS.Timeout | null = null;
  private patienceTimer: NodeJS.Timeout | null = null;
  private silenceStrikes = 0;
  /** Already asked “was that a yes?” since the caller last spoke. */
  private nudged = false;
  private wrapUpTimer: NodeJS.Timeout | null = null;
  private endPlan: EndPlan | null = null;
  private fallback: { step: 'name' | 'number' | 'message'; name?: string; number?: string } | null = null;
  private pendingVoiceSwitch = false;
  private holdIndex = 0;
  /** A reply the client is still waiting to have closed (holdOpen). */
  private unclosed = false;
  /** Holding lines that fit what we're waiting for (e.g. the owner), instead of the employee's usual ones. */
  private holdLinesOverride: string[] | null = null;
  ended = false;
  readonly transcript: { who: string; text: string }[] = [];
  private timing: Timing;

  constructor(callSid: string, private deps: SessionDeps) {
    this.callSid = callSid;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.active = deps.workforce.first;
  }

  /** Everything needed to carry the conversation on after a reconnect, on this server or another. */
  snapshot(): SessionSnapshot | null {
    if (!this.setup) return null;
    return {
      v: 1,
      callSid: this.callSid,
      setup: this.setup,
      history: structuredClone(this.history),
      active: this.active,
      identity: structuredClone(this.identity),
      callerTurns: this.policy.callerTurns,
      answer: this.policy.answer,
      proposals: [...this.policy.proposals],
      transcript: [...this.transcript],
      notes: [...this.contextNotes, ...this.triggerNotes],
      startedAt: this.startedAt,
    };
  }

  /** A session rebuilt from a snapshot: the next attach() is treated as a reconnect, not a new call. */
  static restore(s: SessionSnapshot, deps: SessionDeps): CallSession {
    const session = new CallSession(s.callSid, deps);
    session.setup = s.setup;
    session.history.push(...s.history);
    session.active = deps.workforce.employees[s.active] ? s.active : deps.workforce.first;
    session.identity = s.identity;
    session.policy.callerTurns = s.callerTurns;
    session.policy.answer = s.answer;
    for (const [k, v] of s.proposals) session.policy.proposals.set(k, v);
    session.transcript.push(...s.transcript);
    session.contextNotes.push(...s.notes);
    session.startedAt = s.startedAt;
    session.pendingVoiceSwitch = session.active !== deps.workforce.first;
    return session;
  }

  private publish(e: CallEvent) {
    this.deps.events.publish(e);
  }

  /** True while a Conversation Relay WebSocket is attached. */
  get connected() {
    return this.socket !== null;
  }

  private speech(text: string) {
    return speakingMs(text, this.timing.wordsPerSecond);
  }

  private get workforce() {
    return this.deps.workforce;
  }
  private get employee() {
    return this.workforce.employees[this.active] ?? this.workforce.employees[this.workforce.first]!;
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
    if (!first) {
      // Same call, new connection (a dropped or capped WebSocket, or a return from a transfer nobody answered).
      this.setup = { ...this.setup!, ...setup, from: this.setup!.from };
      if (this.pendingVoiceSwitch) this.switchVoice();
      if (setup.customParameters.resume === 'transfer_failed') {
        this.ended = false;
        this.endPlan = null;
        this.pendingVoiceSwitch = this.active !== this.workforce.first;
        this.triggerNotes.push(`[Note: You tried to put the caller through to ${this.workforce.ownerName} but there was no answer. Apologise briefly, say ${this.workforce.ownerName} has their details, and offer to take a message or help with anything else.]`);
      }
      this.scheduleWrapUp();
      this.schedule();
      if (!this.loop) this.startSilenceTimer();
      return;
    }
    this.setup = setup;
    this.identity = await this.workforce.identify(setup).catch(() => customerCaller());
    const opening = await this.workforce.openCall(setup, this.identity, this.now());
    const greeting = setup.customParameters.greeting || opening.greeting;
    const receptionist = this.employee;
    this.history.push({ role: 'assistant', content: greeting });
    this.transcript.push({ who: receptionist.name, text: greeting });
    this.speakingUntil = Date.now() + this.speech(greeting) + this.timing.connectLeadMs;
    this.contextNotes.push(`[Note: ${opening.note} ${this.identityNote()} You greeted them with: "${greeting}"]`);
    this.publish({ kind: 'call.started', callSid: this.callSid, from: setup.from, knownCaller: opening.knownCaller, mode: this.identity.mode });
    this.publish({ kind: 'employee.said', callSid: this.callSid, employee: receptionist.id, name: receptionist.name, text: greeting });
    this.scheduleWrapUp();
    this.startSilenceTimer();
  }

  /** The call's length limit, counted from when it started (so it carries across reconnects and servers). */
  private scheduleWrapUp() {
    if (this.wrapUpTimer) return;
    const left = this.timing.maxCallMs - (Date.now() - this.startedAt);
    this.wrapUpTimer = setTimeout(() => {
      this.triggerNotes.push('[Note: This call has run for a long time. Wrap up politely in your next reply and offer a call back.]');
      this.schedule();
      this.wrapUpTimer = setTimeout(() => this.finish({ kind: 'hangup', reason: 'maximum call length' }), 60_000).unref();
    }, Math.max(0, left - 60_000)).unref();
  }

  /** What the model is told about the caller's access. Never the principal id, never the scopes' contents beyond names. */
  private identityNote(): string {
    const id = this.identity;
    if (id.mode === 'business_pending') {
      return 'This number is on the business’s approved list, but that is not proof of who is calling. Treat them as a member of the public until they approve this call in their app with verify_business_caller, which you should offer only if they ask for something private.';
    }
    if (id.mode === 'business_verified') {
      return `The caller is verified as ${id.displayName ?? 'an approved business caller'}${id.role ? ` (${id.role})` : ''} for this call. They may use: ${id.scopes.join(', ') || 'nothing private'}.`;
    }
    return 'Treat the caller as a member of the public: public information, and only their own records once verified.';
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
        this.publish({ kind: 'relay.error', callSid: this.callSid, description: msg.description });
        return;
      default:
        return;
    }
  }

  /**
   * The app hands the floor to the colleague the owner named or tapped, so they answer next in their own voice
   * without a model step to bring them in. False when they aren't on this call.
   */
  floor(id: string): boolean {
    const e = this.workforce.employees[id];
    if (!e || this.ended) return false;
    if (id === this.active) return true;
    if (this.turn && this.turn.phase === 'thinking') this.turn.ac.abort();
    this.active = id;
    this.pendingVoiceSwitch = true;
    this.note(`You are now ${e.name}, the ${e.title}, and the owner is speaking to you. Earlier answers above may be your colleagues', not yours.`);
    return true;
  }

  /** Something the app knows that the employee needs for their next reply. The caller never hears it as such. */
  note(text: string) {
    this.contextNotes.push(`[Note: ${text}]`);
  }

  /** The WebSocket closed. If we didn't end the call ourselves, Twilio may reconnect; keep the state. */
  detach(socket: RelaySocket) {
    if (this.socket === socket) this.socket = null;
  }

  // ---------------------------------------------------------------- caller events

  private onPrompt(text: string, last: boolean) {
    this.clearSilenceTimer();
    this.silenceStrikes = 0;
    this.nudged = false;
    // They're speaking again: whatever we were waiting for, they haven't finished.
    this.clearPatience();
    if (!last) return; // partial: the caller is still talking
    const said = sanitiseCallerText(text);
    if (!said) return;
    this.lastCallerFinalAt = Date.now();
    // Finished: they said goodbye, or answered “anything else?” with a no.
    this.callerSaidGoodbye = GOODBYE.test(said) || (OFFERED.test(this.lastEmployeeLine()) && confirmsNoMore(said));
    // Nothing else is waiting for an answer and they've said they're finished: say goodbye and hang up, without asking the model.
    const answering = this.callerQueue.length > 0 || this.triggerNotes.length > 0 || this.turn?.phase === 'acting' || (!!this.loop && !this.turn?.spoken);
    const done = !this.fallback && !answering && (saysFinished(said) || (OFFERED.test(this.lastEmployeeLine()) && (confirmsNoMore(said) || (GOODBYE.test(said) && CLOSING_WORDS.test(plain(said))))));
    const words = plain(said);
    this.mayBeFinished = words.split(' ').length <= 14 && (DECLINES.test(words) || GOODBYE.test(said) || (OFFERED.test(this.lastEmployeeLine()) && !WANTS_MORE.test(words)));
    if (FOUL.test(said)) {
      this.foulStrikes++;
      this.triggerNotes.push(
        this.foulStrikes === 1
          ? '[Note: The caller used foul language. Do not repeat it or argue. Calmly and kindly warn them that you are happy to help but need the language to stay respectful, then carry on helping.]'
          : '[Note: The caller used foul language again after a warning. Kindly say you are sorry but you will have to end the call now, wish them well, and call end_call.]',
      );
    }
    this.policy.callerTurns++;
    const yes = readAnswer(said);
    if (yes !== undefined) this.policy.answer = { turn: this.policy.callerTurns, yes };
    // A no, or a new address, withdraws everything waiting for a yes. Otherwise the yes to the corrected
    // read-back would let the old details through, when the employee corrects in words without asking again.
    if (yes === false || (yes === undefined && /@|\bat\b.*\bdot\b/i.test(said))) this.policy.proposals.clear();
    this.transcript.push({ who: 'Caller', text: said });
    this.publish({ kind: 'caller.said', callSid: this.callSid, text: said });
    if (done) {
      this.turn?.ac.abort();
      this.say(CLOSING_GOODBYE);
      void this.finish({ kind: 'hangup', reason: 'caller confirmed that was all' });
      return;
    }
    if (this.fallback) {
      void this.continueFallback(said);
      return;
    }
    this.callerQueue.push(said);
    // The caller added to what they said before we answered: drop the half-made answer and answer both together.
    if (this.turn?.phase === 'thinking') this.turn.ac.abort();
    const wait = this.patienceFor(this.callerQueue.join(' '));
    if (wait > 0 && !this.loop) {
      this.patienceTimer = setTimeout(() => {
        this.patienceTimer = null;
        this.schedule();
      }, wait);
      this.patienceTimer.unref?.();
      return;
    }
    this.schedule();
  }

  /** How much longer to wait before answering what the caller has said so far (0: answer now). */
  private patienceFor(said: string): number {
    // They asked for time: give it to them.
    if (/\b(let me finish|i'?m still (?:talking|speaking)|i haven'?t finished|wait (?:until|till) i|hold on|hang on|give me a (?:sec|second|moment|minute))\b[^?]*$/i.test(said.replace(/’/g, "'"))) return this.timing.settleMs * 3;
    const settle = said.trim().split(/\s+/).length >= 8 && !/\?\s*$/.test(said) ? this.timing.settleMs : 0;
    if (!this.timing.patienceMs) return settle;
    const ours = [...this.transcript].reverse().find((t) => t.who !== 'Caller')?.text ?? '';
    const askedToSpell = /\?/.test(ours) && /\b(e-?mail|spell|number|postcode|post code|address|reference|registration)\b/i.test(ours);
    const t = said.trim().toLowerCase().replace(/[.,!?]+$/, '');
    const unfinished = /\b(at|dot|underscore|dash|hyphen|and|the|my|is|it's|its|um|uh|er|erm|so|double|triple|plus|oh)$/.test(t);
    const emailSoFar = /@|\bat\b/.test(t) && !/(\.|\bdot\s*)(com|co\.?\s*(dot\s*)?uk|org|net|io|ai|uk|me|info)\b/.test(t);
    if (unfinished || (askedToSpell && emailSoFar)) return Math.round(this.timing.patienceMs * 1.4);
    return askedToSpell ? this.timing.patienceMs : settle;
  }

  private clearPatience() {
    if (this.patienceTimer) clearTimeout(this.patienceTimer);
    this.patienceTimer = null;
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
    // While we're giving the caller time to finish, their words wait (a key press or note doesn't jump the queue either).
    return !this.ended && !this.fallback && !this.patienceTimer && (this.callerQueue.length > 0 || this.triggerNotes.length > 0);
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

    // Whether the caller has heard anything yet in this exchange: until they have, every step is covered by a filler.
    let answered = false;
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
        this.unclosed = !last;
        this.socket?.send({ type: 'text', token, last });
      };
      const filler =
        !answered && triggeredByCaller
          ? setTimeout(() => {
              if (turn.spoken || turn.ac.signal.aborted) return;
              send(FILLERS[Math.floor(Math.random() * FILLERS.length)]!, !this.deps.holdOpen);
              turn.spoken += ' ';
            }, step === 0 ? this.timing.fillerMs : Math.max(0, this.timing.fillerMs - (Date.now() - turnStarted)))
          : null;

      let result: ModelResult;
      try {
        result = await this.deps.model.respond({
          instructions: this.workforce.instructionsFor(this.active),
          tools: toolSpecsFor(this.workforce, this.active),
          input: this.history,
          cacheKey: `${this.workforce.id}:${this.active}`,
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
      // With an action still to run, the answer isn't over yet.
      if (open || this.unclosed || rest.trim()) send(rest, !(this.deps.holdOpen && result.calls.length));
      this.history.push(...result.outputItems);
      const said = turn.spoken.trim();
      if (said) answered = true;
      if (said) {
        this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + this.speech(said);
        this.transcript.push({ who: this.employee.name, text: said });
        this.publish({ kind: 'employee.said', callSid: this.callSid, employee: this.active, name: this.employee.name, text: said });
      }
      if (turn.heard !== undefined) this.contextNotes.push(`[Note: The caller cut you off. They only heard: "${turn.heard.trim()}"]`);

      if (!result.calls.length) {
        // In a meeting the owner leads, their words are never met with silence.
        if (this.deps.ownerEnds && triggeredByCaller && step === 0 && !said) this.say('You’re welcome.');
        this.closeReply();
        this.turn = null;
        this.publishMetrics(turnStarted, firstWordAt, turn.heard !== undefined);
        // A goodbye is never said on a line left open: if the caller had nothing more and the employee signed off, hang up.
        if (this.mayBeFinished && turn.heard === undefined && !this.callerQueue.length && !this.triggerNotes.length && SIGNS_OFF.test(said)) await this.finish({ kind: 'hangup', reason: 'goodbyes said' });
        return;
      }

      // Act. Actions are never cancelled half-way: if the caller speaks meanwhile, we finish and then listen.
      turn.phase = 'acting';
      let quiet = true;
      for (const call of result.calls) {
        const by = this.employee.name;
        const output = await this.withHoldLines(() => executeTool(call, this.toolContext(), this.policy, this.approvalPort()));
        this.history.push({ type: 'function_call_output', call_id: call.callId, output: JSON.stringify(output.result) });
        const reference = typeof output.result.reference === 'string' ? output.result.reference : undefined;
        this.publish({ kind: 'action', callSid: this.callSid, employee: by, tool: call.name, summary: output.summary, permission: output.permission, decision: output.decision, outcome: output.outcome, reference });
        if (output.result.ok === false || !this.workforce.tools.find((t) => t.name === call.name)?.quiet) quiet = false;
      }
      this.turn = null;
      // The question has been asked and only a note was saved: asking the model again would ask the caller twice.
      if (quiet && /\?\s*$/.test(said) && !this.endPlan) {
        this.closeReply();
        this.publishMetrics(turnStarted, firstWordAt, false);
        return;
      }
      if (this.endPlan) {
        // Never hang up without a goodbye: some replies end the call with no words at all.
        const since = this.transcript.slice(this.transcript.map((t) => t.who).lastIndexOf('Caller') + 1);
        if (this.endPlan.kind === 'hangup' && !since.some((t) => FAREWELL.test(t.text))) this.say(this.deps.ownerEnds ? CLOSING_GOODBYE : 'Thank you, have a wonderful day. Goodbye.');
        await this.finish(this.endPlan);
        return;
      }
      if (this.callerQueue.length || this.triggerNotes.length) {
        // New input arrived while acting: the next turn answers it together with these results.
        this.publishMetrics(turnStarted, firstWordAt, false);
        return;
      }
    }
    this.closeReply();
    this.publishMetrics(turnStarted, firstWordAt, false);
  }

  private closeReply() {
    if (!this.unclosed) return;
    this.unclosed = false;
    this.socket?.send({ type: 'text', token: '', last: true });
  }

  private afterAbort(turn: Turn, step: number, userIndex: number, requeue: { context: string[]; triggers: string[]; caller: string[] }) {
    // They cut in: the client has already dropped this reply.
    this.unclosed = false;
    const said = turn.spoken.trim();
    if (said) {
      // Part of the answer reached the caller: keep exactly that, and note how much they heard.
      this.history.push({ role: 'assistant', content: said });
      this.transcript.push({ who: this.employee.name, text: said });
      this.publish({ kind: 'employee.said', callSid: this.callSid, employee: this.active, name: this.employee.name, text: said, interruptedAt: turn.heard });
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
    this.publish({ kind: 'turn.metrics', callSid: this.callSid, firstWordMs: firstWordAt - startedAt, totalMs: Date.now() - startedAt, interrupted });
  }

  private lastEmployeeLine(): string {
    return [...this.transcript].reverse().find((t) => t.who !== 'Caller')?.text ?? '';
  }

  /** Say something outside the model (filler, holding line, fallback). */
  private say(text: string, more = false) {
    if (!this.socket || this.ended) return;
    const last = !(more && this.deps.holdOpen);
    this.unclosed = !last;
    this.socket.send({ type: 'text', token: last ? text : `${text} `, last });
    this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + this.speech(text);
    this.transcript.push({ who: this.employee.name, text });
    this.publish({ kind: 'employee.said', callSid: this.callSid, employee: this.active, name: this.employee.name, text });
  }

  private async withHoldLines<T>(work: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const hold = () => {
      // Never talk over ourselves: wait until the last thing said has finished.
      if (Date.now() >= this.speakingUntil) {
        const lines = this.holdLinesOverride ?? this.employee.holdLines;
        this.say(lines[this.holdIndex++ % lines.length]!, true);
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
    if (!this.socket) {
      this.pendingVoiceSwitch = true;
      return;
    }
    this.socket.send({ type: 'config', language: { ttsProvider: 'ElevenLabs', voice: this.employee.voice } });
  }

  private handoff(to: string, note: string) {
    const e = this.workforce.employees[to];
    if (!e) return;
    // The caller is always told before someone new speaks. The model is asked to say so, but doesn't always.
    const first = e.name.split(/\s+/)[0]!;
    const heard = this.turn?.spoken.toLowerCase() ?? '';
    if (this.turn && !this.deps.holdOpen && this.timing.silenceMs < 300_000 && !heard.includes(first.toLowerCase()) && !heard.includes(e.title.toLowerCase())) {
      this.say(`I’ll bring in ${first === e.title ? 'our' : `${first}, our`} ${e.title} to help with that.`, true);
    }
    this.active = to;
    this.pendingVoiceSwitch = true;
    this.contextNotes.push(`[Note: Handover to you, ${e.name}: ${note}]`);
    this.publish({ kind: 'employee.joined', callSid: this.callSid, employee: to, name: e.name, title: e.title, note });
  }

  // ---------------------------------------------------------------- actions

  private toolContext(activeEmployee = this.active): ToolContext {
    return {
      workforce: this.workforce,
      callSid: this.callSid,
      callerPhone: this.callerPhone,
      activeEmployee,
      identity: this.identity,
      setVerifiedCustomer: (id) => {
        this.identity = { ...this.identity, customerId: id };
        this.publish({ kind: 'identity.changed', callSid: this.callSid, mode: this.identity.mode, how: 'verified as a customer' });
      },
      handoff: (to, note) => this.handoff(to, note),
      consult: (colleague, question) => this.consult(colleague, question),
      endCall: (reason) => {
        const asked = this.transcript.some((t) => t.who !== 'Caller' && OFFERED.test(t.text));
        if (!this.deps.ownerEnds && this.foulStrikes < 2 && !(asked && (this.callerSaidGoodbye || this.mayBeFinished))) return false;
        this.endPlan = { kind: 'hangup', reason };
        return true;
      },
      transferToOwner: (summary) => {
        const r = this.workforce.transferCheck(this.now());
        if (!r.ok) return { willTry: false, reason: r.reason };
        this.endPlan = { kind: 'transfer', summary };
        return { willTry: true };
      },
      verifyBusinessCaller: () => this.verifyBusinessCaller(),
    };
  }

  /**
   * Silent consultation: a colleague answers one question with their own instructions and read-only actions, under
   * the caller's identity (never more access than the caller already has). The caller keeps hearing the same voice.
   */
  private async consult(colleagueId: string, question: string): Promise<{ ok: boolean; answer?: string; error?: string }> {
    const colleague = this.workforce.employees[colleagueId];
    const from = this.active;
    if (!colleague) return { ok: false, error: 'That colleague is not on this team.' };
    if (!colleague.available && !colleague.consultable) return { ok: false, error: `${colleague.name} can't help right now: ${colleague.unavailableReason ?? 'unavailable'}.` };
    if (colleagueId === from) return { ok: false, error: 'That is you.' };
    // The caller hears the team at work: who is being asked, and who is still looking, never dead air.
    // Someone with no name of their own is “our Customer Service Assistant”, never “Customer”.
    const first = colleague.name === colleague.title ? `our ${colleague.title}` : colleague.name.split(/\s+/)[0]!;
    if (this.turn && !this.turn.spoken.trim()) this.say(`Let me just check with ${first}.`, true);
    const before = this.holdLinesOverride;
    this.holdLinesOverride = [`${first}'s just looking now.`, `Still checking with ${first}, bear with me.`];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timing.consultMs);
    const input: HistoryItem[] = [
      {
        role: 'user',
        content:
          `[Note: ${this.employee.name} (${this.employee.title}) is on a call and asks you a quick question. Answer in one or two plain sentences ` +
          `that ${this.employee.name} can pass on. Only state what your actions return. ${this.identityNote()}]\n${question}`,
      },
    ];
    let answer = '';
    try {
      for (let step = 0; step < 3; step++) {
        const result = await this.deps.model.respond({
          instructions: this.workforce.instructionsFor(colleagueId),
          tools: toolSpecsFor(this.workforce, colleagueId, { consulting: true }),
          input,
          cacheKey: `${this.workforce.id}:${colleagueId}:consult`,
          signal: ac.signal,
          onText: () => {},
        });
        input.push(...result.outputItems);
        answer = result.text.trim();
        if (!result.calls.length) break;
        for (const call of result.calls) {
          const out = await executeTool(call, this.toolContext(colleagueId), this.policy, this.approvalPort(), { consulting: true });
          input.push({ type: 'function_call_output', call_id: call.callId, output: JSON.stringify(out.result) });
          this.publish({ kind: 'action', callSid: this.callSid, employee: colleague.name, tool: call.name, summary: out.summary, permission: out.permission, decision: out.decision, outcome: out.outcome });
        }
      }
    } catch (e) {
      this.publish({ kind: 'agent.consulted', callSid: this.callSid, from, to: colleagueId, name: colleague.name, question, answered: false });
      return { ok: false, error: ac.signal.aborted ? `${colleague.name} is taking too long. Offer a call back with the answer.` : `${colleague.name} couldn't be reached.` };
    } finally {
      clearTimeout(timer);
      this.holdLinesOverride = before;
    }
    this.publish({ kind: 'agent.consulted', callSid: this.callSid, from, to: colleagueId, name: colleague.name, question, answered: !!answer });
    return answer ? { ok: true, answer } : { ok: false, error: `${colleague.name} didn't have an answer.` };
  }

  /** Step-up for a number on the approved list: the person approves this exact call in the signed-in app. */
  private async verifyBusinessCaller(): Promise<{ status: 'verified' | 'denied' | 'pending' | 'unavailable'; next?: string }> {
    if (this.identity.mode === 'business_verified') return { status: 'verified', next: 'They are already verified. Carry on.' };
    if (this.identity.mode !== 'business_pending' || !this.workforce.verifyBusinessCaller) {
      return { status: 'unavailable', next: 'This caller can’t be verified as a business user on this line. Help with public information or take a message.' };
    }
    this.holdLinesOverride = ['Still waiting for the approval in your app.', 'Just waiting for that to come through.'];
    let r: CallerIdentity | null | 'pending';
    try {
      r = await this.workforce.verifyBusinessCaller(this.identity, this.callSid, this.timing.verifyWaitMs);
    } catch {
      // Verification services down: fail closed.
      r = null;
    } finally {
      this.holdLinesOverride = null;
    }
    if (r === 'pending') return { status: 'pending', next: 'The approval hasn’t come through. Offer to try again, or to help with something public.' };
    if (!r || r.mode !== 'business_verified') {
      this.publish({ kind: 'identity.changed', callSid: this.callSid, mode: this.identity.mode, how: 'app approval declined or failed' });
      return { status: 'denied', next: 'It wasn’t approved. Say you can only help with public information on this call, and offer a message.' };
    }
    this.identity = r;
    this.publish({ kind: 'identity.changed', callSid: this.callSid, mode: r.mode, role: r.role, how: 'approved in the app' });
    this.contextNotes.push(`[Note: ${this.identityNote()}]`);
    return { status: 'verified', next: `Thank ${r.displayName ?? 'them'} and carry on with what they asked.` };
  }

  private approvalPort(): ApprovalPort {
    return {
      request: async (summary, runLater) => {
        const approval = this.deps.approvals.create({ callSid: this.callSid, employee: this.employee.name, summary });
        this.publish({ kind: 'approval.requested', callSid: this.callSid, id: approval.id, summary, employee: this.employee.name });
        await this.workforce.requestApproval({ id: approval.id, code: approval.code, summary, employee: `${this.employee.name} (${this.employee.title})` }, this.callSid).catch((e) => console.warn(`[session ${this.callSid}] approval request not sent`, e));
        const owner = this.workforce.ownerName;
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
          ? `[Note: ${this.workforce.ownerName} has just approved: ${summary}. It's done. Tell the caller now, briefly.]`
          : decision === 'approved'
            ? `[Note: ${this.workforce.ownerName} approved "${summary}" but it failed: ${String(result?.error ?? 'unknown error')}. Apologise and offer a call back.]`
            : `[Note: ${this.workforce.ownerName} has declined: ${summary}. Tell the caller kindly that ${this.workforce.ownerName} will be in touch.]`,
      );
      // If the caller is mid-reply, this is picked up straight after; if the line is quiet, we speak up now.
      this.schedule();
    } else if (this.callerPhone) {
      const w = this.workforce;
      await w.textCaller(this.callerPhone, ok ? `${w.businessName}: good news, ${w.ownerName} has approved this: ${summary}.` : `${w.businessName}: ${w.ownerName} will be in touch about your request.`, this.callSid);
    }
  }

  // ---------------------------------------------------------------- silence, endings, failures

  private startSilenceTimer() {
    this.clearSilenceTimer();
    if (this.ended || this.fallback) return;
    const playing = Math.max(0, this.speakingUntil - Date.now());
    // Not on a call the owner leads or one that waits in silence by design.
    if (!this.nudged && this.silenceStrikes === 0 && !this.deps.ownerEnds && this.timing.silenceMs < 300_000 && this.timing.confirmNudgeMs < this.timing.silenceMs && ASKS_YES.test(this.lastEmployeeLine()) && !OFFERED.test(this.lastEmployeeLine())) {
      this.silenceTimer = setTimeout(() => {
        if (this.loop || this.ended) return;
        this.nudged = true;
        this.say('Sorry, I didn’t catch that. Was that a yes?');
        this.startSilenceTimer();
      }, playing + this.timing.confirmNudgeMs).unref();
      return;
    }
    const wait = playing + this.timing.silenceMs;
    this.silenceTimer = setTimeout(() => {
      if (this.loop || this.ended) return;
      this.silenceStrikes++;
      if (this.silenceStrikes === 1) {
        this.say('Are you still there?');
        this.startSilenceTimer();
      } else {
        this.say('I will be terminating the call now, please do call back if you need help with anything else, have a wonderful day. Goodbye.');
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
    this.say(`Sorry, I'm having a problem on my side. I'll make sure ${this.workforce.ownerName} gets your message. Can I take your name?`);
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
      const m = await this.workforce.takeMessage({ name: f.name ?? 'Caller', callbackNumber: f.number || this.callerPhone, message: said, urgent: false }, this.callSid).catch(() => false);
      const owner = this.workforce.ownerName;
      this.say(m ? `Got it. ${owner} will call you back as soon as possible. Thanks for calling, goodbye.` : `Thanks. ${owner} will call you back. Goodbye.`);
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
    if (plan.kind === 'transfer') {
      await this.workforce.notifyOwner(`Call coming through from ${this.callerPhone || 'a withheld number'}: ${plan.summary}`, this.callSid).catch(() => null);
    }
    // Hang up (or hand over) only once the goodbye has been heard. Nothing else waits on this.
    const wait = Math.min(Math.max(0, this.speakingUntil - Date.now()), 12_000);
    const handoffData = plan.kind === 'transfer' ? { action: 'transfer', summary: plan.summary } : { action: 'hangup', reason: plan.reason };
    setTimeout(() => {
      this.socket?.send({ type: 'end', handoffData: JSON.stringify(handoffData) });
      this.publish({ kind: 'call.ended', callSid: this.callSid, reason: plan.kind === 'transfer' ? 'transferred to the owner' : plan.reason });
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
      this.publish({ kind: 'call.ended', callSid: this.callSid, reason });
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
      this.publish({ kind: 'call.summary', callSid: this.callSid, summary });
      await this.workforce.notifyOwner(`Call summary: ${summary}`, this.callSid);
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
