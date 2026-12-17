import { z } from 'zod';
import type { SmsSender } from '../../src/lib/sms.js';
import { standardInstructions } from '../../src/agents/instructions.js';
import { coreTools } from '../../src/orchestration/core-tools.js';
import { customerCaller, tool, type Employee, type ToolDef, type Workforce } from '../../src/orchestration/types.js';
import { alternativesWithin, normaliseSlot, estimateEvent, hireFee, isoDate, longDate, NORTHMERE, NORTHMERE_ABOUT, NORTHMERE_FAQS, NORTHMERE_POLICIES, NORTHMERE_PRICE_LIST, pounds, SEEDED_DATES, viewingSlots, viewingText, type DateStatus } from './rules.js';

/**
 * Northmere House as a synthetic business: the same actions the hosted Employly app gives its receptionist, over an
 * in-memory diary. Everything the receptionist says about dates, prices and viewings comes from these actions.
 * Every action answers { ok: false, error } when it could not do the thing, and the engine only lets the receptionist
 * say something happened when the result says so.
 */
export class NorthmereBackend {
  venue: Record<string, DateStatus> = { ...SEEDED_DATES };
  viewings = new Map<string, { id: string; slot: string; name: string; phone: string; callSid: string }>();
  leads = new Map<string, { callSid: string; name: string; phone?: string; date?: string; guests?: number; valuePence?: number }>();
  followUps: { callSid: string; reason: string; what: string }[] = [];
  now = () => Date.now();

  freeViewings() {
    return viewingSlots(this.now()).filter((s) => !this.viewings.has(s));
  }
  /** One viewing per call or number; a time can only be taken once. Repeating the same booking returns it again. */
  book(callSid: string, slot: string, name: string, phone: string) {
    const mine = [...this.viewings.values()].find((v) => v.callSid === callSid || v.phone === phone);
    if (mine) return mine.slot === slot ? ({ ok: true, repeated: true, viewing: mine } as const) : ({ ok: false, error: `They already have a viewing for ${viewingText(mine.slot)}.` } as const);
    if (!viewingSlots(this.now()).includes(slot)) return { ok: false, error: 'That isn’t one of the viewing times on offer.' } as const;
    if (this.viewings.has(slot)) return { ok: false, error: 'That viewing time has just been taken.' } as const;
    const viewing = { id: `vw_${this.viewings.size + 1}`, slot, name, phone, callSid };
    this.viewings.set(slot, viewing);
    return { ok: true, repeated: false, viewing } as const;
  }
  reset() {
    this.venue = { ...SEEDED_DATES };
    this.viewings.clear();
    this.leads.clear();
    this.followUps = [];
  }
}

const CATERING = z.enum(['classic', 'premium', 'none', 'external']);

export function northmereTools(b: NorthmereBackend, sms: SmsSender): ToolDef<any>[] {
  const free = () => Object.entries(b.venue).filter(([d, s]) => s === 'available' && d >= new Date(b.now()).toISOString().slice(0, 10)).map(([d]) => d).sort();
  return [
    tool({
      name: 'check_date',
      description: 'Is one particular date free? Always use this before telling a caller a date is available or taken.',
      schema: z.strictObject({ date: z.string().describe('YYYY-MM-DD') }),
      permission: 'auto',
      readOnly: true,
      describe: (a) => `Check ${a.date} in the diary`,
      async run(a) {
        if (!isoDate(a.date)) return { ok: false, error: 'That isn’t a date I can read.' };
        const status = b.venue[a.date];
        if (status === 'available') return { ok: true, date: longDate(a.date), status, hire_fee: pounds(hireFee(a.date)) };
        if (status === 'booked') return { ok: true, date: longDate(a.date), status, other_free_dates: free().map(longDate) };
        return { ok: true, date: longDate(a.date), status: 'not_in_the_diary', next: 'The diary has no record of this date: do not say it is free or taken. Offer the events manager.' };
      },
    }),
    tool({
      name: 'estimate_cost',
      description: 'Work out an estimate from the stored prices. Always use this for any figure.',
      schema: z.strictObject({ date: z.string(), guests: z.number().int().describe('Guests for the day (150 at most)'), catering: CATERING, drinks_reception: z.boolean(), evening_guests: z.number().int().describe('Total guests for the evening reception, up to 200, including the day guests; 0 if no evening party') }),
      permission: 'auto',
      readOnly: true,
      describe: (a) => `Estimate for ${a.guests} guests on ${a.date}`,
      async run(a) {
        const e = estimateEvent({ date: a.date, guests: a.guests, catering: a.catering, drinksReception: a.drinks_reception, eveningGuests: a.evening_guests || undefined });
        if (!e.ok) return { ok: false, error: e.error };
        const status = b.venue[a.date] ?? 'not_in_the_diary';
        return { ok: true, date_status: status, ...(status !== 'available' ? { warning: status === 'booked' ? 'This date is already booked: say so, and offer free dates.' : 'This date is not in the diary: do not say it is free.' } : {}), breakdown: e.lines.map((l) => `${l.label}: ${pounds(l.amount)}`), total: pounds(e.total), deposit_to_secure: pounds(e.deposit), notes: e.notes, ...(e.review.length ? { needs_events_manager: e.review } : {}) };
      },
    }),
    tool({
      name: 'suggest_within_budget',
      description: 'The estimate is over budget: find options that fit, using only free dates and the stored prices. Never offer a discount.',
      schema: z.strictObject({ budget_pounds: z.number().int(), guests: z.number().int(), catering: z.enum(['classic', 'premium']), drinks_reception: z.boolean() }),
      permission: 'auto',
      readOnly: true,
      describe: (a) => `Find options within £${a.budget_pounds}`,
      async run(a) {
        const options = alternativesWithin({ budget: a.budget_pounds * 100, guests: a.guests, catering: a.catering, drinksReception: a.drinks_reception, availableDates: free() });
        if (!options.length) return { ok: true, options: [], next: 'Nothing on the price list fits. Say so kindly and offer the events manager; never a discount.' };
        return { ok: true, options: options.map((o) => ({ date: longDate(o.date), catering: o.catering, drinks_reception: o.drinksReception, guests: o.guests, total: pounds(o.total), differs: o.changes })) };
      },
    }),
    tool({
      name: 'list_viewing_times',
      description: 'Free viewing times, soonest first. Offer two or three at a time.',
      schema: z.strictObject({ from_date: z.string().describe('Only times on or after this date, YYYY-MM-DD, or an empty string') }),
      permission: 'auto',
      readOnly: true,
      describe: () => 'Check free viewing times',
      async run(a) {
        const from = isoDate(a.from_date) ? a.from_date : '';
        const times = b.freeViewings().filter((s) => !from || s.slice(0, 10) >= from).slice(0, 8);
        return { ok: true, times: times.map((s) => ({ start: s, spoken: viewingText(s) })), how_to_book: 'Use the exact start value, e.g. 2027-02-18T14:00.' };
      },
    }),
    tool({
      name: 'book_viewing',
      description: 'Book a free viewing at one of the free times (the exact start value). The caller confirms first.',
      schema: z.strictObject({ start: z.string(), name: z.string() }),
      permission: 'confirm',
      confirmKey: (a) => `${normaliseSlot(a.start)}|${a.name.toLowerCase()}`,
      describe: (a) => `Book a free viewing for ${a.name} on ${viewingText(a.start)}`,
      async run(a, ctx) {
        const slot = normaliseSlot(a.start);
        if (!slot) return { ok: false, error: 'That isn’t a viewing time I can read.', next: 'Use list_viewing_times (with from_date) and pass the exact start value.' };
        const r = b.book(ctx.callSid, slot, a.name.trim(), ctx.callerPhone);
        return r.ok ? { ok: true, booked: viewingText(r.viewing.slot), reference: r.viewing.id, note: 'A viewing does not reserve a wedding date.' } : { ok: false, error: r.error };
      },
    }),
    tool({
      name: 'send_confirmation_sms',
      description: 'Text the viewing confirmation to the number the caller is ringing from. Only when they ask.',
      schema: z.strictObject({}),
      permission: 'confirm',
      describe: () => 'Text the viewing confirmation to the number they are calling from',
      async run(_a, ctx) {
        const v = [...b.viewings.values()].find((x) => x.callSid === ctx.callSid);
        if (!v) return { ok: false, error: 'No viewing has been booked on this call.' };
        const r = await sms.send(ctx.callerPhone, `${NORTHMERE.name}: your free viewing is booked for ${viewingText(v.slot)}. A viewing does not reserve a date.`, ctx.callSid);
        return r.sent ? { ok: true, status: 'handed to the network: say it is on its way, not that it has arrived' } : { ok: false, error: 'The text could not be sent.', next: 'Say it did not go and offer to read the details out.' };
      },
    }),
    tool({
      name: 'capture_enquiry',
      description: 'Save the caller’s name and what they want as an enquiry for the sales team. It does not contact them.',
      schema: z.strictObject({ name: z.string(), date: z.string().describe('YYYY-MM-DD or empty'), guests: z.number().int().describe('0 if unknown') }),
      permission: 'auto',
      describe: (a) => `Save the enquiry from ${a.name}`,
      async run(a, ctx) {
        const value = isoDate(a.date) && a.guests > 0 ? (() => { const e = estimateEvent({ date: a.date, guests: a.guests, catering: 'none', drinksReception: false }); return e.ok ? e.total : undefined; })() : undefined;
        b.leads.set(ctx.callSid, { callSid: ctx.callSid, name: a.name, phone: ctx.callerPhone || undefined, date: isoDate(a.date) ? a.date : undefined, guests: a.guests || undefined, valuePence: value });
        return { ok: true, saved: true };
      },
    }),
    tool({
      name: 'ask_events_manager',
      description: 'A person is needed: bespoke quotations, outside caterers, extra bar, discounts, dates not in the diary, over capacity. Say they will be in touch; never promise a time.',
      schema: z.strictObject({ reason: z.string(), details: z.string() }),
      permission: 'auto',
      describe: (a) => `Ask the events manager: ${a.details}`,
      async run(a, ctx) {
        if (!b.followUps.some((f) => f.callSid === ctx.callSid && f.reason === a.reason)) b.followUps.push({ callSid: ctx.callSid, reason: a.reason, what: a.details });
        return { ok: true, recorded: true };
      },
    }),
    tool({
      name: 'look_up_answer',
      description: 'Look something up in the venue’s own information.',
      schema: z.strictObject({ question: z.string() }),
      permission: 'auto',
      readOnly: true,
      describe: (a) => `Look up: ${a.question}`,
      async run(a) {
        const words = a.question.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
        const hits = NORTHMERE_FAQS.filter((f) => words.some((w) => `${f.question} ${f.answer}`.toLowerCase().includes(w))).slice(0, 4);
        return hits.length ? { ok: true, facts: hits.map((f) => `${f.question} ${f.answer}`) } : { ok: true, facts: [], next: 'Nothing found. Say you are not sure and offer the events manager.' };
      },
    }),
  ];
}

export const AMELIA_TOOLS = ['look_up_answer', 'check_date', 'estimate_cost', 'suggest_within_budget', 'list_viewing_times', 'book_viewing', 'send_confirmation_sms', 'capture_enquiry', 'ask_events_manager', 'ask_colleague', 'bring_in_colleague', 'end_call'];

export function northmereWorkforce(b: NorthmereBackend, sms: SmsSender): Workforce {
  const amelia: Employee = {
    id: 'receptionist',
    name: NORTHMERE.receptionist,
    title: 'AI receptionist',
    remit: 'answers every call, answers questions about the venue, checks dates, works out estimates and books free viewings',
    persona: `You are ${NORTHMERE.receptionist}, the AI receptionist at ${NORTHMERE.name}, a luxury wedding and events venue in ${NORTHMERE.county}. Warm, natural, concise. Never offer a date without check_date, never work out a price yourself, never invent a discount. A viewing is free and does not reserve a date; only the 25% deposit does. Anything bespoke goes to the events manager. If an action is not ok, say honestly that it did not work.${' A viewing is a visit, not an event date: for a day or time they want to visit, use list_viewing_times with from_date and never check_date. Ask for confirmation once: book_viewing and send_confirmation_sms read the details back themselves, so do not ask whether to go ahead first. You do not have the venue postcode: say so and use ask_events_manager to have it sent. Nobody can be put through to a person on this line, so never offer it or say you are putting someone through. When a caller is upset, apologise once, plainly, then straight away use ask_events_manager to record exactly what they want (a callback, a refund or deposit question, a complaint) and tell them it is recorded and the events manager will be in touch, with no promised time. Do this as soon as you know what they want: do not wait for their name or for them to ask twice. You can use the number they are ringing from. Never argue, never offer a discount, and never promise a refund or say what happened to a deposit. If they ask whether you are a real person, say you are an AI. If a caller keeps changing details, keep a short running tally of the latest choice, answer the question asked (use estimate_cost for the latest figures, and say what changes between options), and only save or book once they confirm the final version.'}`,
    tools: AMELIA_TOOLS,
    holdLines: ['Let me have a look.', 'One moment.'],
    voice: '',
    available: true,
  };
  const employees = { receptionist: amelia };
  const w: Workforce = {
    id: 'northmere',
    businessName: NORTHMERE.name,
    ownerName: 'the events manager',
    first: 'receptionist',
    employees,
    tools: [...coreTools(['receptionist']), ...northmereTools(b, sms)],
    instructionsFor: () => standardInstructions(amelia, w, [NORTHMERE_ABOUT, NORTHMERE_PRICE_LIST, NORTHMERE_POLICIES].join('\n\n')),
    identify: async () => customerCaller(),
    openCall: async () => ({ greeting: `Hello, you’re through to ${NORTHMERE.name}. I’m ${NORTHMERE.receptionist}, the AI receptionist. How can I help?`, note: 'Demonstration business.' }),
    transferCheck: () => ({ ok: false, reason: 'Nobody is available to take the call.' }),
    takeMessage: async () => true,
    requestApproval: async () => {},
    notifyOwner: async () => ({ sent: false }),
    textCaller: async () => ({ sent: false }),
  };
  return w;
}
