import { EventEmitter } from 'node:events';

/** Everything the live dashboard shows, as it happens. */
export type CallEvent =
  | { kind: 'call.started'; callSid: string; from: string; knownCaller?: string; at: string }
  | { kind: 'call.ended'; callSid: string; reason: string; at: string }
  | { kind: 'caller.said'; callSid: string; text: string; at: string }
  | { kind: 'employee.said'; callSid: string; employee: string; name: string; text: string; interruptedAt?: string; at: string }
  | { kind: 'employee.joined'; callSid: string; employee: string; name: string; title: string; note: string; at: string }
  | { kind: 'action'; callSid: string; employee: string; tool: string; summary: string; permission: string; outcome: string; at: string }
  | { kind: 'approval.requested'; callSid: string; id: string; code: string; summary: string; employee: string; at: string }
  | { kind: 'approval.decided'; callSid: string; id: string; decision: string; by: string; at: string }
  | { kind: 'sms'; callSid?: string; to: string; body: string; sent: boolean; at: string }
  | { kind: 'turn.metrics'; callSid: string; firstWordMs: number; totalMs: number; interrupted: boolean; at: string }
  | { kind: 'call.summary'; callSid: string; summary: string; at: string }
  | { kind: 'relay.error'; callSid: string; description: string; at: string };

type Without<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export class EventBus extends EventEmitter {
  private recent: CallEvent[] = [];

  publish(e: Without<CallEvent, 'at'>) {
    const event = { ...e, at: new Date().toISOString() } as CallEvent;
    this.recent.push(event);
    if (this.recent.length > 2_000) this.recent.splice(0, 500);
    this.emit('event', event);
  }

  history() {
    return [...this.recent];
  }
}
