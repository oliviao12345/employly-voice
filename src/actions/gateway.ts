import { z } from 'zod';
import type { FunctionCall } from '../agents/model.js';
import type { PermissionLevel, ToolContext, ToolDef, ToolResult, Workforce } from '../orchestration/types.js';

/** Per-call memory the gateway needs. */
export interface PolicyState {
  /** Counts the caller's finished turns. A confirmation only counts if the caller has spoken since the read-back. */
  callerTurns: number;
  proposals: Map<string, { turn: number; summary: string }>;
  /** The caller's latest clear yes or no, and the turn it came in. Anything else they say leaves it as it was. */
  answer?: { turn: number; yes: boolean };
}

/** Words that withdraw or change what was read back. */
const SAYS_NO = /\b(no|nope|nah|not|don'?t|do not|never|wait|stop|hold on|hang on|wrong|incorrect|isn'?t|actually|instead|but|change)\b/;
const SAYS_YES = /\b(yes|yeah|yep|yup|aye|correct|that'?s (?:right|fine|correct|perfect|great)|sure|ok|okay|alright|go (?:ahead|for it|on)|do (?:it|that)|please do|(?:book|send|post|move|cancel|save) (?:it|that|them|me|us)|sounds (?:good|great|fine|perfect)|perfect|lovely|great|fine|absolutely|definitely|of course|confirm(?:ed)?)\b/;

/** true: a clear yes. false: a no or a change. undefined: neither, so it confirms nothing. */
export function readAnswer(said: string): boolean | undefined {
  const t = said.toLowerCase().replace(/’/g, "'").replace(/\b(no problem|no worries|not a problem|why not)\b/g, ' ');
  if (SAYS_NO.test(t)) return false;
  if (/\?\s*$/.test(t)) return undefined;
  return SAYS_YES.test(t) ? true : undefined;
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

/** Why the gateway decided what it did, for the live timeline and the audit trail. */
export type Decision = 'unknown_action' | 'not_your_job' | 'invalid_arguments' | 'needs_business_verification' | 'out_of_scope' | 'needs_verified_customer' | 'blocked' | 'awaiting_confirmation' | 'awaiting_owner' | 'declined_by_owner' | 'not_in_consultation' | 'allowed';

export interface Executed {
  result: ToolResult;
  permission: PermissionLevel;
  decision: Decision;
  /** Plain English for the timeline: what was asked for. */
  summary: string;
  /** Plain English for the timeline: what happened. */
  outcome: string;
}

const stable = (v: unknown): string =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? `{${Object.keys(v as object).sort().map((k) => `${k}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
    : JSON.stringify(v);

const RANK: Record<PermissionLevel, number> = { auto: 0, confirm: 1, owner: 2, blocked: 3 };

/** JSON Schema for OpenAI strict function calling. */
export function parametersFor(def: ToolDef): Record<string, unknown> {
  const schema = z.toJSONSchema(def.schema, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

/** The tool list one employee may use, as the model sees it. In a consultation, read-only actions only. */
export function toolSpecsFor(workforce: Workforce, employeeId: string, opts: { consulting?: boolean } = {}) {
  const byName = new Map(workforce.tools.map((t) => [t.name, t]));
  const employee = workforce.employees[employeeId];
  if (!employee) return [];
  return employee.tools
    .map((name) => byName.get(name))
    .filter((d): d is ToolDef => !!d && (!opts.consulting || (!!d.readOnly && d.name !== 'ask_colleague')))
    .map((def) => ({ name: def.name, description: def.description, parameters: parametersFor(def) }));
}

/**
 * Runs one action the model asked for, after every check. Nothing here trusts the model or the caller: the
 * employee's remit, the caller's mode and scopes, customer verification, read-back-and-confirm, owner approval and
 * blocked actions are all decided in code, again at the moment of execution.
 */
export async function executeTool(call: FunctionCall, ctx: ToolContext, policy: PolicyState, approvals: ApprovalPort, opts: { consulting?: boolean } = {}): Promise<Executed> {
  const w = ctx.workforce;
  const def = w.tools.find((t) => t.name === call.name);
  if (!def) return { result: { ok: false, error: `No action called ${call.name}.` }, permission: 'blocked', decision: 'unknown_action', summary: call.name, outcome: 'Unknown action' };

  const employee = w.employees[ctx.activeEmployee];
  if (!employee?.tools.includes(call.name)) {
    const owner = Object.values(w.employees).find((e) => e.available && e.tools.includes(call.name));
    return {
      result: { ok: false, error: 'not_your_job', next: owner ? `Bring in ${owner.name} (${owner.id}) with bring_in_colleague, or ask them with ask_colleague.` : 'Offer to take a message.' },
      permission: 'blocked',
      decision: 'not_your_job',
      summary: call.name,
      outcome: `Not ${employee?.name ?? 'this employee'}'s job`,
    };
  }
  if (opts.consulting && !def.readOnly) {
    return { result: { ok: false, error: 'During a quick check you can only look things up.' }, permission: 'blocked', decision: 'not_in_consultation', summary: call.name, outcome: 'Not allowed in a quick check' };
  }

  let args: unknown;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    return { result: { ok: false, error: 'invalid_arguments: not JSON' }, permission: def.permission, decision: 'invalid_arguments', summary: call.name, outcome: 'Garbled request' };
  }
  const parsed = def.schema.safeParse(args);
  if (!parsed.success) {
    return {
      result: { ok: false, error: `invalid_arguments: ${parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join('.')} ${i.message}`).join('; ')}` },
      permission: def.permission,
      decision: 'invalid_arguments',
      summary: call.name,
      outcome: 'Garbled request',
    };
  }
  const input = parsed.data;

  // Business information: only for a verified business caller holding the scope. Nobody else learns it exists.
  if (def.scope) {
    const id = ctx.identity;
    if (id.mode === 'business_pending') {
      return {
        result: { ok: false, error: 'needs_business_verification', next: 'Say you need them to approve this call in their Employly app first, then call verify_business_caller.' },
        permission: def.permission,
        decision: 'needs_business_verification',
        summary: def.name,
        outcome: 'Waiting for the caller to approve in the app',
      };
    }
    if (id.mode !== 'business_verified' || !id.scopes.includes(def.scope)) {
      return {
        result: {
          ok: false,
          error: 'not_available_to_this_caller',
          next:
            id.mode === 'business_verified'
              ? 'Their role does not include this. Say plainly you can’t share that on this call and offer to pass the request to the owner.'
              : 'This is not something you can help with on this line. Say so politely without hinting at what internal information exists, and offer to take a message.',
        },
        permission: 'blocked',
        decision: 'out_of_scope',
        summary: def.name,
        outcome: 'Refused: not allowed for this caller',
      };
    }
  }

  if (def.needsVerifiedCustomer && !ctx.identity.customerId) {
    return {
      result: { ok: false, error: 'customer_not_verified', next: 'Check who they are first (for example their full name and postcode), then try again.' },
      permission: def.permission,
      decision: 'needs_verified_customer',
      summary: await def.describe(input, ctx),
      outcome: 'Waiting for the caller to be verified',
    };
  }

  const summary = await def.describe(input, ctx);
  const configured = w.permissionFor?.(call.name) ?? def.permission;
  const escalated = (await def.escalate?.(input, ctx)) ?? null;
  const level = escalated && RANK[escalated] > RANK[configured] ? escalated : configured;

  const run = async (): Promise<ToolResult> => {
    try {
      return await def.run(input, ctx);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
  const done = (result: ToolResult, how: string): Executed => ({
    result,
    permission: level,
    decision: 'allowed',
    summary,
    outcome: result.ok === false ? `Failed: ${String(result.error ?? 'not done')}` : how,
  });

  if (level === 'blocked') {
    return {
      result: { ok: false, status: 'not_allowed', next: `This can't be done on a call. Say so kindly and offer to take a message for ${w.ownerName}.` },
      permission: level,
      decision: 'blocked',
      summary,
      outcome: 'Blocked by the rules',
    };
  }

  // Anything that would stop the action is said now, before the caller is asked to confirm it.
  const stopped = level === 'confirm' || level === 'owner' ? await def.precheck?.(input, ctx) : null;
  if (stopped) return done(stopped, 'Not done');

  if (level === 'confirm') {
    const key = `${call.name}:${def.confirmKey ? def.confirmKey(input) : stable(input)}`;
    const proposal = policy.proposals.get(key);
    const said = policy.answer;
    const confirmed = !!proposal && !!said?.yes && said.turn > proposal.turn;
    if (!proposal || !confirmed) {
      // After a no or a change, only a yes given from here on counts.
      if (!proposal || (said && !said.yes && said.turn > proposal.turn)) policy.proposals.set(key, { turn: policy.callerTurns, summary });
      return {
        result: {
          ok: false,
          status: 'needs_caller_confirmation',
          read_back: summary,
          next: 'Read this back to the caller in your own words and ask them to confirm. Then stop and wait. Only if they clearly say yes, call this again with exactly the same details. If they correct anything, read the new details back first.',
        },
        permission: level,
        decision: 'awaiting_confirmation',
        summary,
        outcome: 'Read back, waiting for the caller’s yes',
      };
    }
    policy.proposals.delete(key);
    return done(await run(), 'Done after the caller confirmed');
  }

  if (level === 'owner') {
    const decision = await approvals.request(summary, run);
    if (decision.status === 'declined') {
      return { result: { ok: false, status: 'declined_by_owner', next: `Tell the caller ${w.ownerName} can't approve this on the call and will be in touch.` }, permission: level, decision: 'declined_by_owner', summary, outcome: 'Owner said no' };
    }
    if (decision.status === 'pending') {
      return {
        result: {
          ok: false,
          status: 'waiting_for_owner',
          next: `${w.ownerName} has been asked and hasn't replied yet. Tell the caller you've asked, they don't need to wait on the line, and they'll hear the outcome as soon as ${w.ownerName} decides. Then carry on helping.`,
        },
        permission: level,
        decision: 'awaiting_owner',
        summary,
        outcome: 'Waiting for the owner',
      };
    }
    return done(await run(), 'Done with the owner’s OK');
  }

  return done(await run(), 'Done');
}
