import { z } from 'zod';
import { tool, type ToolDef } from './types.js';

/**
 * The actions every phone line has, whatever the business: the three kinds of handover (silent consultation,
 * warm transfer, a person), taking a message, a business caller's step-up check, and ending the call.
 * `colleagues` is the business's live registry, so the model can only name employees who exist.
 */
export function coreTools(colleagues: string[]): ToolDef<any>[] {
  const ids = colleagues.length ? (colleagues as [string, ...string[]]) : (['receptionist'] as [string, ...string[]]);
  return [
    tool({
      name: 'ask_colleague',
      description:
        'Silent consultation: ask a colleague a quick question (for example availability or a status) while you stay on the call. ' +
        'Use this instead of bringing them in when a short answer is all the caller needs. Say who you are checking with first, e.g. "Let me just check with Ava."',
      schema: z.strictObject({ colleague: z.enum(ids), question: z.string().describe('The exact question, with what the caller has already told you.') }),
      permission: 'auto',
      readOnly: true,
      describe: (a, ctx) => `Ask ${ctx.workforce.employees[a.colleague]?.name ?? a.colleague} quietly: ${a.question}`,
      async run(a, ctx) {
        const r = await ctx.consult(a.colleague, a.question);
        const name = ctx.workforce.employees[a.colleague]?.name.split(/\s+/)[0] ?? 'they';
        return r.ok ? { ok: true, answer: r.answer, next: `Pass this on in your own words, saying it came from ${name} (e.g. "${name} says...").` } : { ok: false, error: r.error };
      },
    }),
    tool({
      name: 'bring_in_colleague',
      description:
        'Warm transfer: bring a colleague onto the call to take over (they speak next, in their own voice). Use when the caller needs that colleague’s work, not just one answer. ' +
        'Say who you are bringing in and why in one short line first. The handover note means the caller never repeats themselves.',
      schema: z.strictObject({ colleague: z.enum(ids), handover_note: z.string().describe('What the caller needs and what is already established, in one or two sentences.') }),
      permission: 'auto',
      describe: (a, ctx) => {
        const e = ctx.workforce.employees[a.colleague];
        return e ? `Bring in ${e.name} (${e.title})` : `Bring in ${a.colleague}`;
      },
      async run(a, ctx) {
        const e = ctx.workforce.employees[a.colleague];
        if (!e) return { ok: false, error: 'That colleague is not on this team. Offer to take a message instead.' };
        if (a.colleague === ctx.activeEmployee) return { ok: false, error: 'That is you. Carry on helping the caller.' };
        if (!e.available) return { ok: false, error: `${e.name} can't help right now: ${e.unavailableReason ?? 'unavailable'}. Explain kindly and offer a message or a call back.` };
        ctx.handoff(a.colleague, a.handover_note);
        return { ok: true, now_speaking: e.name, instruction: `You are now ${e.name}. Greet the caller and pick up from the handover note.` };
      },
    }),
    tool({
      name: 'take_message',
      description: 'Take a message for the business when nobody can help right now.',
      schema: z.strictObject({ name: z.string(), callback_number: z.string().describe('Use the caller’s number if they say "this number"'), message: z.string(), urgent: z.boolean() }),
      permission: 'auto',
      describe: (a) => `Take a message from ${a.name}`,
      async run(a, ctx) {
        const number = /^\+?\d[\d ]{6,}$/.test(a.callback_number) ? a.callback_number.replace(/\s/g, '') : ctx.callerPhone;
        const ok = await ctx.workforce.takeMessage({ name: a.name, callbackNumber: number, message: a.message, urgent: a.urgent }, ctx.callSid);
        return ok ? { ok: true, tell_caller: `${ctx.workforce.ownerName} has the message and will call back.` } : { ok: false, error: 'The message could not be saved. Apologise and ask them to call back later.' };
      },
    }),
    tool({
      name: 'transfer_to_owner',
      description: 'Put the caller through to a person. Use when they ask for a person, are upset, or nobody on the team can help. Say you are putting them through first.',
      schema: z.strictObject({ reason: z.string(), summary_for_owner: z.string().describe('Who is calling and what they need, in one or two sentences.') }),
      permission: 'auto',
      describe: (a) => `Put the caller through to a person: ${a.reason}`,
      async run(a, ctx) {
        const r = ctx.transferToOwner(a.summary_for_owner);
        if (!r.willTry) return { ok: false, reason: r.reason, next: 'Explain kindly and offer to take a message instead.' };
        return { ok: true, next: 'The call is being put through now. Say nothing more.' };
      },
    }),
    tool({
      name: 'verify_business_caller',
      description:
        'Ask a business caller to approve this call in their Employly app before anything private. Only for a caller the system has told you is on the business’s approved list. ' +
        'Tell them you are sending a request to their app first.',
      schema: z.strictObject({}),
      permission: 'auto',
      describe: () => 'Ask the caller to approve this call in their app',
      async run(_a, ctx) {
        const r = await ctx.verifyBusinessCaller();
        return { ok: r.status === 'verified', status: r.status, next: r.next };
      },
    }),
    tool({
      name: 'end_call',
      description: 'Hang up. Only after the caller has said bye or goodbye themselves: ask if there is anything else, say a warm goodbye, and wait for theirs. It does nothing before that.',
      schema: z.strictObject({ reason: z.string() }),
      permission: 'auto',
      describe: () => 'End the call',
      async run(a, ctx) {
        if (!ctx.endCall(a.reason)) return { ok: false, next: 'Do not hang up yet. The caller has not said goodbye. Ask if there is anything else you can help with, say a warm goodbye, and wait for them to say bye. Call end_call only after that.' };
        return { ok: true };
      },
    }),
  ];
}

export const CORE_TOOL_NAMES = ['ask_colleague', 'bring_in_colleague', 'take_message', 'transfer_to_owner', 'verify_business_caller', 'end_call'] as const;
