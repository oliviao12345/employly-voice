import { z } from 'zod';
import type { BusinessBackend } from '../business/backend.js';
import { EMPLOYEE_IDS, type BusinessProfile, type EmployeeId, type PermissionLevel } from '../business/types.js';
import { spokenDateTime, spokenInvoiceNumber, spokenMoney, spokenPriceRange } from '../lib/spoken.js';
import { EMPLOYEES } from './employees.js';

/** What an action can see and do. Supplied by the call session. */
export interface ToolContext {
  business: BusinessProfile;
  backend: BusinessBackend;
  callSid: string;
  callerPhone: string;
  activeEmployee: EmployeeId;
  verifiedCustomerId: string | null;
  setVerifiedCustomer(id: string): void;
  handoff(to: EmployeeId, note: string): void;
  endCall(reason: string): void;
  transferToOwner(summary: string): { willTry: boolean; reason?: string };
  sendSms(to: string, body: string): Promise<{ sent: boolean }>;
  notifyOwner(body: string): Promise<{ sent: boolean }>;
}

export type ToolResult = Record<string, unknown>;

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  permission: PermissionLevel;
  /** Account actions: only after verify_caller succeeds. */
  needsVerifiedCaller?: boolean;
  /** A stricter level for some inputs (e.g. a refund over the business's limit is blocked). */
  escalate?(args: z.infer<S>, ctx: ToolContext): Promise<PermissionLevel | null> | PermissionLevel | null;
  /** Plain English: what this will do. Read back to the caller, shown to the owner and on the dashboard. */
  describe(args: z.infer<S>, ctx: ToolContext): Promise<string> | string;
  run(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
}

function tool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** Honest about texts: with live texts off, the caller is told it's been prepared, not that it was sent. */
const textOutcome = (r: { sent: boolean }) =>
  r.sent ? { text: 'sent' } : { text: 'prepared but not sent (texts are switched off on this line)', tell_caller: 'Say the details are noted; do not say a text is on its way.' };

const serviceIds = (b: BusinessProfile) => b.services.map((s) => s.id);
const serviceName = (b: BusinessProfile, id: string) => b.services.find((s) => s.id === id)?.name ?? id;

export const TOOLS: ToolDef<any>[] = [
  tool({
    name: 'verify_caller',
    description: 'Check who the caller is before discussing their account, invoices or bookings. Ask for their full name and postcode first.',
    schema: z.strictObject({ full_name: z.string(), postcode: z.string().describe('As heard, e.g. "BS3 1AB"') }),
    permission: 'auto',
    describe: (a) => `Check the caller is ${a.full_name} at ${a.postcode}`,
    async run(a, ctx) {
      const c = await ctx.backend.verifyCustomer(a.full_name, a.postcode);
      if (!c) return { verified: false, next: 'Say you could not find a match, and check the spelling of the surname and the postcode once. If it still fails, offer to take a message.' };
      ctx.setVerifiedCustomer(c.id);
      return { verified: true, first_name: c.firstName };
    },
  }),
  tool({
    name: 'bring_in_colleague',
    description: 'Bring a colleague onto the call to take over (they speak next, in their own voice). Give a handover note so the caller never repeats themselves.',
    schema: z.strictObject({
      colleague: z.enum(EMPLOYEE_IDS),
      handover_note: z.string().describe('What the caller needs and anything already established, in one or two sentences.'),
    }),
    permission: 'auto',
    describe: (a) => `Bring in ${EMPLOYEES[a.colleague as EmployeeId].name} (${EMPLOYEES[a.colleague as EmployeeId].title})`,
    async run(a, ctx) {
      const to = a.colleague as EmployeeId;
      if (!ctx.business.team.includes(to)) return { ok: false, error: `${EMPLOYEES[to].title} is not on this team. Take a message instead.` };
      if (to === ctx.activeEmployee) return { ok: false, error: 'That is you. Carry on helping the caller.' };
      ctx.handoff(to, a.handover_note);
      return { ok: true, now_speaking: EMPLOYEES[to].name, instruction: `You are now ${EMPLOYEES[to].name}. Greet the caller and pick up from the handover note.` };
    },
  }),
  tool({
    name: 'take_message',
    description: 'Take a message for the owner when nobody can help right now.',
    schema: z.strictObject({ name: z.string(), callback_number: z.string().describe('E.164 if possible; use the caller’s number if they say "this number"'), message: z.string(), urgent: z.boolean() }),
    permission: 'auto',
    describe: (a) => `Take a message from ${a.name} for the owner`,
    async run(a, ctx) {
      const number = /^\+?\d[\d ]{6,}$/.test(a.callback_number) ? a.callback_number.replace(/\s/g, '') : ctx.callerPhone;
      const m = await ctx.backend.takeMessage({ name: a.name, callbackNumber: number, message: a.message, urgent: a.urgent });
      await ctx.notifyOwner(`${a.urgent ? 'URGENT message' : 'Message'} from ${a.name} (${number}): ${a.message}`);
      return { ok: true, message_id: m.id, tell_caller: `${ctx.business.ownerName} has the message and will call back.` };
    },
  }),
  tool({
    name: 'transfer_to_owner',
    description: 'Put the caller through to the owner, a real person. Use when the caller asks for a person, is upset, or you cannot help. Say you are putting them through first.',
    schema: z.strictObject({ reason: z.string(), summary_for_owner: z.string().describe('Who is calling and what they need, in one or two sentences.') }),
    permission: 'auto',
    describe: (a) => `Put the caller through to the owner: ${a.reason}`,
    async run(a, ctx) {
      const r = ctx.transferToOwner(a.summary_for_owner);
      if (!r.willTry) return { ok: false, reason: r.reason, next: 'Explain kindly and offer to take a message instead.' };
      return { ok: true, next: 'The call is being transferred now. Say nothing more.' };
    },
  }),
  tool({
    name: 'end_call',
    description: 'Hang up, after you have said goodbye and the caller has nothing else.',
    schema: z.strictObject({ reason: z.string() }),
    permission: 'auto',
    describe: () => 'End the call',
    async run(a, ctx) {
      ctx.endCall(a.reason);
      return { ok: true };
    },
  }),

  // Executive Assistant
  tool({
    name: 'find_appointment_slots',
    description: 'Find the soonest free times for a service. Optionally a weekday and part of the day.',
    schema: z.strictObject({
      service_id: z.string().describe('One of the service ids'),
      weekday: z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']).nullable().describe('Only if the caller asked for a particular day; otherwise null for the soonest times'),
      part_of_day: z.enum(['morning', 'afternoon', 'any']),
    }),
    permission: 'auto',
    describe: (a, ctx) => `Look for times for ${serviceName(ctx.business, a.service_id)}`,
    async run(a, ctx) {
      if (!serviceIds(ctx.business).includes(a.service_id)) return { ok: false, error: `Unknown service. Use one of: ${serviceIds(ctx.business).join(', ')}` };
      const slots = await ctx.backend.findSlots(a.service_id, { day: a.weekday ?? undefined, partOfDay: a.part_of_day });
      if (!slots.length) return { ok: true, slots: [], next: 'No times found. Offer another day or take a message.' };
      return { ok: true, slots: slots.map((s) => ({ slot_id: s.id, when: s.spoken })) };
    },
  }),
  tool({
    name: 'book_appointment',
    description: 'Book a slot from find_appointment_slots. For a verified caller leave the new-customer fields null. For a new caller give name, phone and postcode.',
    schema: z.strictObject({
      slot_id: z.string(),
      service_id: z.string(),
      new_customer_name: z.string().nullable(),
      new_customer_phone: z.string().nullable(),
      new_customer_postcode: z.string().nullable(),
      notes: z.string().nullable().describe('What the engineer should know, e.g. "boiler making a banging noise"'),
    }),
    permission: 'confirm',
    async describe(a, ctx) {
      const when = spokenDateTime(a.slot_id.replace(/^slot_/, ''), ctx.business.timezone);
      const who = ctx.verifiedCustomerId ? (await ctx.backend.getCustomer(ctx.verifiedCustomerId))?.name : a.new_customer_name;
      return `Book ${serviceName(ctx.business, a.service_id)} for ${who ?? 'the caller'} on ${when}`;
    },
    async run(a, ctx) {
      const newCustomer = ctx.verifiedCustomerId
        ? undefined
        : a.new_customer_name && a.new_customer_postcode
          ? { name: a.new_customer_name, phone: a.new_customer_phone || ctx.callerPhone, postcode: a.new_customer_postcode }
          : null;
      if (newCustomer === null) return { ok: false, error: 'Need the caller’s name and postcode (or verify them) before booking.' };
      try {
        const appt = await ctx.backend.book({ slotId: a.slot_id, serviceId: a.service_id, customerId: ctx.verifiedCustomerId ?? undefined, newCustomer, notes: a.notes ?? undefined });
        if (!ctx.verifiedCustomerId) ctx.setVerifiedCustomer(appt.customerId);
        const when = spokenDateTime(appt.start, ctx.business.timezone);
        const to = newCustomer?.phone ?? ctx.callerPhone;
        const r = await ctx.sendSms(to, `${ctx.business.name}: you're booked in for ${serviceName(ctx.business, a.service_id)} on ${when}. Reply to this text if you need to change it.`);
        return { ok: true, booked: when, confirmation: textOutcome(r) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e), next: 'Apologise and offer the next free time.' };
      }
    },
  }),
  tool({
    name: 'list_my_appointments',
    description: 'The verified caller’s bookings and where each job is up to (booked, engineer on the way, done).',
    schema: z.strictObject({}),
    permission: 'auto',
    needsVerifiedCaller: true,
    describe: () => 'Look up the caller’s bookings',
    async run(_a, ctx) {
      const list = await ctx.backend.appointmentsFor(ctx.verifiedCustomerId!);
      return {
        ok: true,
        appointments: list.map((x) => ({
          appointment_id: x.id,
          service: serviceName(ctx.business, x.serviceId),
          when: spokenDateTime(x.start, ctx.business.timezone),
          engineer: x.engineer,
          status: x.status.replace(/_/g, ' '),
          notes: x.notes ?? null,
        })),
      };
    },
  }),
  tool({
    name: 'cancel_appointment',
    description: 'Cancel one of the verified caller’s bookings.',
    schema: z.strictObject({ appointment_id: z.string() }),
    permission: 'confirm',
    needsVerifiedCaller: true,
    async describe(a, ctx) {
      const appt = (await ctx.backend.appointmentsFor(ctx.verifiedCustomerId ?? '')).find((x) => x.id === a.appointment_id);
      return appt ? `Cancel the ${serviceName(ctx.business, appt.serviceId)} on ${spokenDateTime(appt.start, ctx.business.timezone)}` : 'Cancel a booking';
    },
    async run(a, ctx) {
      const r = await ctx.backend.cancelAppointment(ctx.verifiedCustomerId!, a.appointment_id);
      return r ? { ok: true } : { ok: false, error: 'No booking with that id that can still be cancelled.' };
    },
  }),

  // Accounts Assistant
  tool({
    name: 'list_invoices',
    description: 'The verified caller’s invoices: amount, paid, balance, and any payment that looks taken twice.',
    schema: z.strictObject({}),
    permission: 'auto',
    needsVerifiedCaller: true,
    describe: () => 'Look up the caller’s invoices',
    async run(_a, ctx) {
      const list = await ctx.backend.invoicesFor(ctx.verifiedCustomerId!);
      return {
        ok: true,
        invoices: list.map((i) => ({
          invoice_id: i.id,
          say_number_as: spokenInvoiceNumber(i.number),
          for: i.description,
          amount: spokenMoney(i.amountPence),
          paid: spokenMoney(i.paidPence),
          balance: i.balancePence < 0 ? `overpaid by ${spokenMoney(-i.balancePence)}` : spokenMoney(i.balancePence),
          possible_double_charges: i.duplicatePayments.map((d) => ({ payment_id: d.paymentId, amount_pence: d.amountPence, amount: spokenMoney(d.amountPence), method: d.method })),
        })),
      };
    },
  }),
  tool({
    name: 'send_payment_link',
    description: 'Text the verified caller a secure link to pay an invoice.',
    schema: z.strictObject({ invoice_id: z.string() }),
    permission: 'confirm',
    needsVerifiedCaller: true,
    async describe(a, ctx) {
      const inv = (await ctx.backend.invoicesFor(ctx.verifiedCustomerId ?? '')).find((i) => i.id === a.invoice_id);
      const c = await ctx.backend.getCustomer(ctx.verifiedCustomerId ?? '');
      return `Text a payment link for ${inv ? `${inv.number}, ${spokenMoney(inv.balancePence)}` : 'the invoice'} to the number ending ${(c?.phone ?? ctx.callerPhone).slice(-3).split('').join(' ')}`;
    },
    async run(a, ctx) {
      const c = await ctx.backend.getCustomer(ctx.verifiedCustomerId!);
      const url = await ctx.backend.paymentLink(ctx.verifiedCustomerId!, a.invoice_id);
      const r = await ctx.sendSms(c?.phone ?? ctx.callerPhone, `${ctx.business.name}: pay securely here ${url}`);
      return { ok: true, ...textOutcome(r) };
    },
  }),
  tool({
    name: 'issue_refund',
    description: 'Refund a payment on the verified caller’s invoice (for example a double charge). Always needs the owner’s approval; the action asks them.',
    schema: z.strictObject({ invoice_id: z.string(), payment_id: z.string(), amount_pence: z.number(), reason: z.string() }),
    permission: 'owner',
    needsVerifiedCaller: true,
    escalate: (a, ctx) => (a.amount_pence > ctx.business.policies.refundLimitPence ? 'blocked' : null),
    async describe(a, ctx) {
      const c = await ctx.backend.getCustomer(ctx.verifiedCustomerId ?? '');
      return `Refund ${spokenMoney(a.amount_pence)} to ${c?.name ?? 'the caller'} (${a.reason})`;
    },
    async run(a, ctx) {
      const r = await ctx.backend.refundPayment(ctx.verifiedCustomerId!, a.invoice_id, a.payment_id, a.amount_pence);
      return { ok: true, refund_id: r.refundId, tell_caller: 'The refund is done and usually shows in three to five working days.' };
    },
  }),

  // Customer Service
  tool({
    name: 'log_complaint',
    description: 'Log a complaint or problem so the owner follows it up today.',
    schema: z.strictObject({ summary: z.string(), severity: z.enum(['low', 'medium', 'high']) }),
    permission: 'auto',
    describe: (a) => `Log a ${a.severity} priority complaint: ${a.summary}`,
    async run(a, ctx) {
      const t = await ctx.backend.openTicket({ customerId: ctx.verifiedCustomerId ?? undefined, summary: a.summary, severity: a.severity });
      await ctx.notifyOwner(`Complaint (${a.severity}) from ${ctx.callerPhone}: ${a.summary}`);
      return { ok: true, reference: t.id.slice(-4).toUpperCase().split('').join(' '), tell_caller: `${ctx.business.ownerName} will personally follow this up today.` };
    },
  }),

  // Sales
  tool({
    name: 'estimate_price',
    description: 'A price range for a service from the price list, with what changes it.',
    schema: z.strictObject({ service_id: z.string() }),
    permission: 'auto',
    describe: (a, ctx) => `Estimate a price for ${serviceName(ctx.business, a.service_id)}`,
    async run(a, ctx) {
      const s = ctx.business.services.find((x) => x.id === a.service_id);
      if (!s) return { ok: false, error: `Unknown service. Use one of: ${serviceIds(ctx.business).join(', ')}` };
      return { ok: true, service: s.name, price: spokenPriceRange(s.fromPence, s.toPence), what_changes_it: s.description, survey_needed: s.id === 'boiler-install' };
    },
  }),
  tool({
    name: 'send_estimate_by_text',
    description: 'Text the caller a written price estimate.',
    schema: z.strictObject({ service_id: z.string(), mobile_number: z.string().nullable().describe('Null to use the number they are calling from') }),
    permission: 'confirm',
    describe: (a, ctx) => `Text an estimate for ${serviceName(ctx.business, a.service_id)} to ${a.mobile_number ?? 'the number they are calling from'}`,
    async run(a, ctx) {
      const s = ctx.business.services.find((x) => x.id === a.service_id);
      if (!s) return { ok: false, error: 'Unknown service.' };
      const price = s.fromPence === s.toPence ? `£${(s.fromPence / 100).toFixed(2)}` : `£${(s.fromPence / 100).toFixed(0)} to £${(s.toPence / 100).toFixed(0)}`;
      const to = a.mobile_number?.replace(/\s/g, '') || ctx.callerPhone;
      const r = await ctx.sendSms(to, `${ctx.business.name} estimate: ${s.name}, ${price}. ${s.description} Reply to book.`);
      return { ok: true, ...textOutcome(r) };
    },
  }),
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** JSON Schema for OpenAI strict function calling. */
export function parametersFor(def: ToolDef): Record<string, unknown> {
  const schema = z.toJSONSchema(def.schema, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

export function toolSpecsFor(employee: EmployeeId) {
  return EMPLOYEES[employee].tools.map((name) => {
    const def = TOOLS_BY_NAME.get(name);
    if (!def) throw new Error(`Unknown tool ${name}`);
    return { name, description: def.description, parameters: parametersFor(def) };
  });
}
