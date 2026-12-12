import type { FunctionCall } from '../agent/model.js';
import type { PermissionLevel } from '../business/types.js';
import { EMPLOYEES } from '../workforce/employees.js';
import { TOOLS_BY_NAME, type ToolContext, type ToolResult } from '../workforce/tools.js';

/** Per-call memory the gate needs. */
export interface PolicyState {
  /** Counts the caller's finished turns. A confirmation only counts if the caller has spoken since the read-back. */
  callerTurns: number;
  proposals: Map<string, { turn: number; summary: string }>;
}

export function newPolicyState(): PolicyState {
  return { callerTurns: 0, proposals: new Map() };
}

export interface ApprovalPort {
  /**
   * Ask the owner. Resolves with their decision if it comes quickly, otherwise 'pending'. If it's pending and the
   * owner later approves, `runLater` is called and the caller is told the outcome (during or after the call).
   */
  request(summary: string, runLater: () => Promise<ToolResult>): Promise<{ status: 'approved' | 'declined' | 'pending'; code: string }>;
}

export interface Executed {
  result: ToolResult;
  permission: PermissionLevel;
  /** Plain English for the dashboard: what was asked for. */
  summary: string;
  /** Plain English for the dashboard: what happened. */
  outcome: string;
}

const stable = (v: unknown): string =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? `{${Object.keys(v as object).sort().map((k) => `${k}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
    : JSON.stringify(v);

/**
 * Runs one action the model asked for, after every check. Nothing here trusts the model or the caller: the employee's
 * remit, caller verification, read-back-and-confirm, owner approval and blocked actions are all decided in code.
 */
export async function executeTool(call: FunctionCall, ctx: ToolContext, policy: PolicyState, approvals: ApprovalPort): Promise<Executed> {
  const def = TOOLS_BY_NAME.get(call.name);
  if (!def) return { result: { ok: false, error: `No action called ${call.name}.` }, permission: 'blocked', summary: call.name, outcome: 'Unknown action' };

  const employee = EMPLOYEES[ctx.activeEmployee];
  if (!employee.tools.includes(call.name)) {
    const owner = Object.values(EMPLOYEES).find((e) => e.tools.includes(call.name) && ctx.business.team.includes(e.id));
    return {
      result: { ok: false, error: 'not_your_job', next: owner ? `Bring in ${owner.name} (${owner.id}) with bring_in_colleague.` : 'Offer to take a message.' },
      permission: 'blocked',
      summary: call.name,
      outcome: `Not ${employee.name}'s job`,
    };
  }

  let args: unknown;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    return { result: { ok: false, error: 'invalid_arguments: not JSON' }, permission: def.permission, summary: call.name, outcome: 'Garbled request' };
  }
  const parsed = def.schema.safeParse(args);
  if (!parsed.success) {
    return { result: { ok: false, error: `invalid_arguments: ${parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')} ${i.message}`).join('; ')}` }, permission: def.permission, summary: call.name, outcome: 'Garbled request' };
  }
  const input = parsed.data;

  if (def.needsVerifiedCaller && !ctx.verifiedCustomerId) {
    return {
      result: { ok: false, error: 'caller_not_verified', next: 'Ask for their full name and postcode, then call verify_caller.' },
      permission: def.permission,
      summary: await def.describe(input, ctx),
      outcome: 'Waiting for the caller to be verified',
    };
  }

  const summary = await def.describe(input, ctx);
  const configured = ctx.business.permissions?.[call.name] ?? def.permission;
  const escalated = (await def.escalate?.(input, ctx)) ?? null;
  const rank: Record<PermissionLevel, number> = { auto: 0, confirm: 1, owner: 2, blocked: 3 };
  const level = escalated && rank[escalated] > rank[configured] ? escalated : configured;

  const run = async (): Promise<ToolResult> => {
    try {
      return await def.run(input, ctx);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  if (level === 'blocked') {
    return {
      result: { ok: false, status: 'not_allowed', next: `This can't be done on a call. Say so kindly and offer to take a message for ${ctx.business.ownerName}.` },
      permission: level,
      summary,
      outcome: 'Blocked by the rules',
    };
  }

  if (level === 'confirm') {
    const key = `${call.name}:${stable(input)}`;
    const proposal = policy.proposals.get(key);
    if (!proposal || policy.callerTurns <= proposal.turn) {
      if (!proposal) policy.proposals.set(key, { turn: policy.callerTurns, summary });
      return {
        result: {
          ok: false,
          status: 'needs_caller_confirmation',
          read_back: summary,
          next: 'Read this back to the caller in your own words and ask them to confirm. Only if they clearly say yes, call this again with exactly the same details.',
        },
        permission: level,
        summary,
        outcome: 'Read back, waiting for the caller’s yes',
      };
    }
    policy.proposals.delete(key);
    const result = await run();
    return { result, permission: level, summary, outcome: result.ok === false ? `Failed: ${String(result.error ?? '')}` : 'Done after the caller confirmed' };
  }

  if (level === 'owner') {
    const decision = await approvals.request(summary, run);
    if (decision.status === 'declined') {
      return { result: { ok: false, status: 'declined_by_owner', next: `Tell the caller ${ctx.business.ownerName} can't approve this on the call and will be in touch.` }, permission: level, summary, outcome: 'Owner said no' };
    }
    if (decision.status === 'pending') {
      return {
        result: {
          ok: false,
          status: 'waiting_for_owner',
          next: `${ctx.business.ownerName} has been asked and hasn't replied yet. Tell the caller you've asked, they don't need to wait on the line, and they'll hear the outcome as soon as ${ctx.business.ownerName} decides. Then carry on helping.`,
        },
        permission: level,
        summary,
        outcome: 'Waiting for the owner',
      };
    }
    const result = await run();
    return { result, permission: level, summary, outcome: result.ok === false ? `Failed: ${String(result.error ?? '')}` : 'Done with the owner’s OK' };
  }

  const result = await run();
  return { result, permission: level, summary, outcome: result.ok === false ? 'Not done' : 'Done' };
}
