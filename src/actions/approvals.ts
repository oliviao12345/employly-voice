import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

export type Decision = 'approved' | 'declined';

export interface Approval {
  id: string;
  /** Four digits the owner texts back ("YES 4821"). */
  code: string;
  callSid: string;
  employee: string;
  /** Plain English: what will happen if the owner says yes. */
  summary: string;
  createdAt: string;
  status: 'waiting' | Decision | 'expired';
  decidedBy?: string;
}

/**
 * Owner approvals. An approval is created during a call, the owner decides by text reply or on the dashboard, and the
 * call is told the outcome whenever it comes: during the call (the employee says so) or after it (the caller gets a
 * text). Nothing waits on a screen.
 */
export class ApprovalBroker extends EventEmitter {
  private approvals = new Map<string, Approval>();
  private waiters = new Map<string, ((d: Decision) => void)[]>();

  create(input: { callSid: string; employee: string; summary: string }): Approval {
    let code = '';
    do code = String(randomInt(1000, 10000));
    while ([...this.approvals.values()].some((a) => a.code === code && a.status === 'waiting'));
    const approval: Approval = { id: randomUUID(), code, status: 'waiting', createdAt: new Date().toISOString(), ...input };
    this.approvals.set(approval.id, approval);
    this.emit('requested', approval);
    return approval;
  }

  get(id: string) {
    return this.approvals.get(id);
  }

  list() {
    return [...this.approvals.values()];
  }

  /** Resolve by id or by the four-digit code. Returns null when there's nothing waiting under that reference. */
  decide(ref: string, decision: Decision, by: string): Approval | null {
    const a = this.approvals.get(ref) ?? [...this.approvals.values()].find((x) => x.code === ref && x.status === 'waiting');
    if (!a || a.status !== 'waiting') return null;
    a.status = decision;
    a.decidedBy = by;
    this.emit('decided', a);
    for (const w of this.waiters.get(a.id) ?? []) w(decision);
    this.waiters.delete(a.id);
    return a;
  }

  /** Resolves with the decision, or 'pending' if the owner hasn't decided within `ms`. The approval stays open. */
  wait(id: string, ms: number, signal?: AbortSignal): Promise<Decision | 'pending'> {
    const a = this.approvals.get(id);
    if (!a) return Promise.resolve('pending');
    if (a.status === 'approved' || a.status === 'declined') return Promise.resolve(a.status);
    return new Promise((resolve) => {
      const done = (r: Decision | 'pending') => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const onAbort = () => done('pending');
      const timer = setTimeout(() => done('pending'), ms);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.onDecided(id, done);
    });
  }

  /** Called once, when the owner decides (immediately if they already have). */
  onDecided(id: string, cb: (d: Decision) => void) {
    const a = this.approvals.get(id);
    if (a && (a.status === 'approved' || a.status === 'declined')) return cb(a.status);
    const list = this.waiters.get(id) ?? [];
    list.push(cb);
    this.waiters.set(id, list);
  }

  /** Parse an owner's text reply: "YES 4821", "no 4821", "approve 4821". */
  static parseReply(body: string): { decision: Decision; code: string } | null {
    const m = body.trim().toLowerCase().match(/^(yes|y|approve|approved|ok|no|n|decline|declined|reject)\b\D*(\d{4})\b/);
    if (!m) return null;
    return { decision: ['no', 'n', 'decline', 'declined', 'reject'].includes(m[1]!) ? 'declined' : 'approved', code: m[2]! };
  }
}
