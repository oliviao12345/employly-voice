import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

/**
 * The call's audit trail, as it happens. Every event has an id and a per-call sequence number, so a viewer that
 * reconnects can ask for everything after the last one it saw, and a store can drop duplicates.
 * Events carry plain-English summaries, never secrets, codes or full records.
 */
export type CallEvent =
  | { kind: 'call.started'; callSid: string; from: string; knownCaller?: string; mode: string }
  | { kind: 'call.ended'; callSid: string; reason: string }
  | { kind: 'caller.said'; callSid: string; text: string }
  | { kind: 'employee.said'; callSid: string; employee: string; name: string; text: string; interruptedAt?: string }
  | { kind: 'identity.changed'; callSid: string; mode: string; role?: string; how: string }
  | { kind: 'agent.consulted'; callSid: string; from: string; to: string; name: string; question: string; answered: boolean }
  | { kind: 'employee.joined'; callSid: string; employee: string; name: string; title: string; note: string }
  | { kind: 'action'; callSid: string; employee: string; tool: string; summary: string; permission: string; decision: string; outcome: string; reference?: string }
  | { kind: 'approval.requested'; callSid: string; id: string; summary: string; employee: string }
  | { kind: 'approval.decided'; callSid: string; id: string; decision: string; by: string }
  | { kind: 'sms'; callSid?: string; to: string; body: string; sent: boolean }
  | { kind: 'turn.metrics'; callSid: string; firstWordMs: number; totalMs: number; interrupted: boolean }
  | { kind: 'call.summary'; callSid: string; summary: string }
  | { kind: 'relay.error'; callSid: string; description: string };

export type StampedEvent = CallEvent & { id: string; seq: number; at: string };

type Without<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export class EventBus extends EventEmitter {
  private recent: StampedEvent[] = [];
  private seqs = new Map<string, number>();

  publish(e: CallEvent): StampedEvent {
    const key = e.callSid ?? '-';
    const seq = (this.seqs.get(key) ?? 0) + 1;
    this.seqs.set(key, seq);
    const event = { ...e, id: randomUUID(), seq, at: new Date().toISOString() } as StampedEvent;
    this.recent.push(event);
    if (this.recent.length > 2_000) this.recent.splice(0, 500);
    this.emit('event', event);
    return event;
  }

  /** Everything kept in memory, or for one call after a sequence number (for a viewer that reconnects). */
  history(callSid?: string, afterSeq = 0) {
    return this.recent.filter((e) => (!callSid || e.callSid === callSid) && e.seq > afterSeq);
  }
}

export type { Without };
