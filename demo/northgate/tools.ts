import { z } from 'zod';
import type { SmsSender } from '../../src/lib/sms.js';
import { spokenDateTime, spokenInvoiceNumber, spokenMoney, spokenPriceRange } from '../../src/lib/spoken.js';
import { tool, type ToolContext, type ToolDef } from '../../src/orchestration/types.js';
import type { BusinessBackend } from './backend.js';
import type { BusinessProfile } from './types.js';

interface Deps {
  business: BusinessProfile;
  backend: BusinessBackend;
  sms: SmsSender;
}

/** Honest about texts: with live texts off, the caller is told it's been prepared, not that it was sent. */
const textOutcome = (r: { sent: boolean }) =>
  r.sent ? { text: 'sent' } : { text: 'prepared but not sent (texts are switched off on this line)', tell_caller: 'Say the details are noted; do not say a text is on its way.' };

const serviceIds = (b: BusinessProfile) => b.services.map((s) => s.id);
const serviceName = (b: BusinessProfile, id: string) => b.services.find((s) => s.id === id)?.name ?? id;

/** The demo business's own actions. The engine's core actions (handovers, messages, ending) come from coreTools(). */
export function northgateTools(d: Deps): ToolDef<any>[] {
  const { business, backend } = d;
  const sms = (to: string, text: string, ctx: ToolContext) => d.sms.send(to, text, ctx.callSid);
  return [
  tool({
    name: 'verify_caller',
    description: 'Check who the caller is before discussing their account, invoices or bookings. Ask for their full name and postcode first.',
    schema: z.strictObject({ full_name: z.string(), postcode: z.string().describe('As heard, e.g. "BS3 1AB"') }),
    permission: 'auto',
    describe: (a) => `Check the caller is ${a.full_name} at ${a.postcode}`,
    async run(a, ctx) {
      const c = await backend.verifyCustomer(a.full_name, a.postcode);
      if (!c) return { verified: false, next: 'Say you could not find a match, and check the spelling of the surname and the postcode once. If it still fails, offer to take a message.' };
      ctx.setVerifiedCustomer(c.id);
      return { verified: true, first_name: c.firstName };
    },
  }),
  // Executive Assistant
  tool({
    name: 'find_appointment_slots',
    readOnly: true,
    description: 'Find the soonest free times for a service. Optionally a weekday and part of the day.',
    schema: z.strictObject({
      service_id: z.string().describe('One of the service ids'),
      weekday: z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']).nullable().describe('Only if the caller asked for a particular day; otherwise null for the soonest times'),
      part_of_day: z.enum(['morning', 'afternoon', 'any']),
    }),
    permission: 'auto',
    describe: (a, ctx) => `Look for times for ${serviceName(business, a.service_id)}`,
    async run(a, ctx) {
      if (!serviceIds(business).includes(a.service_id)) return { ok: false, error: `Unknown service. Use one of: ${serviceIds(business).join(', ')}` };
      const slots = await backend.findSlots(a.service_id, { day: a.weekday ?? undefined, partOfDay: a.part_of_day });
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
    // The caller's yes covers the slot, the job and who it's for; rewording the notes doesn't need another yes.
    confirmKey: (a) => [a.slot_id, a.service_id, a.new_customer_name ?? '', a.new_customer_phone ?? ''].join('|').toLowerCase(),
    async describe(a, ctx) {
      const when = spokenDateTime(a.slot_id.replace(/^slot_/, ''), business.timezone);
      const who = ctx.identity.customerId ? (await backend.getCustomer(ctx.identity.customerId))?.name : a.new_customer_name;
      return `Book ${serviceName(business, a.service_id)} for ${who ?? 'the caller'} on ${when}`;
    },
    async run(a, ctx) {
      const newCustomer = ctx.identity.customerId
        ? undefined
        : a.new_customer_name && a.new_customer_postcode
          ? { name: a.new_customer_name, phone: a.new_customer_phone || ctx.callerPhone, postcode: a.new_customer_postcode }
          : null;
      if (newCustomer === null) return { ok: false, error: 'Need the caller’s name and postcode (or verify them) before booking.' };
      try {
        const appt = await backend.book({ slotId: a.slot_id, serviceId: a.service_id, customerId: ctx.identity.customerId ?? undefined, newCustomer, notes: a.notes ?? undefined });
        if (!ctx.identity.customerId) ctx.setVerifiedCustomer(appt.customerId);
        const when = spokenDateTime(appt.start, business.timezone);
        const to = newCustomer?.phone ?? ctx.callerPhone;
        const r = await sms(to, `${business.name}: you're booked in for ${serviceName(business, a.service_id)} on ${when}. Reply to this text if you need to change it.`, ctx);
        return { ok: true, booked: when, confirmation: textOutcome(r) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e), next: 'Apologise and offer the next free time.' };
      }
    },
  }),
  tool({
    name: 'list_my_appointments',
    readOnly: true,
    description: 'The verified caller’s bookings and where each job is up to (booked, engineer on the way, done).',
    schema: z.strictObject({}),
    permission: 'auto',
    needsVerifiedCustomer: true,
    describe: () => 'Look up the caller’s bookings',
    async run(_a, ctx) {
      const list = await backend.appointmentsFor(ctx.identity.customerId!);
      return {
        ok: true,
        appointments: list.map((x) => ({
          appointment_id: x.id,
          service: serviceName(business, x.serviceId),
          when: spokenDateTime(x.start, business.timezone),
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
    needsVerifiedCustomer: true,
    async describe(a, ctx) {
      const appt = (await backend.appointmentsFor(ctx.identity.customerId ?? '')).find((x) => x.id === a.appointment_id);
      return appt ? `Cancel the ${serviceName(business, appt.serviceId)} on ${spokenDateTime(appt.start, business.timezone)}` : 'Cancel a booking';
    },
    async run(a, ctx) {
      const r = await backend.cancelAppointment(ctx.identity.customerId!, a.appointment_id);
      return r ? { ok: true } : { ok: false, error: 'No booking with that id that can still be cancelled.' };
    },
  }),

  // Accounts Assistant
  tool({
    name: 'list_invoices',
    readOnly: true,
    description: 'The verified caller’s invoices: amount, paid, balance, and any payment that looks taken twice.',
    schema: z.strictObject({}),
    permission: 'auto',
    needsVerifiedCustomer: true,
    describe: () => 'Look up the caller’s invoices',
    async run(_a, ctx) {
      const list = await backend.invoicesFor(ctx.identity.customerId!);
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
    needsVerifiedCustomer: true,
    async describe(a, ctx) {
      const inv = (await backend.invoicesFor(ctx.identity.customerId ?? '')).find((i) => i.id === a.invoice_id);
      const c = await backend.getCustomer(ctx.identity.customerId ?? '');
      return `Text a payment link for ${inv ? `${inv.number}, ${spokenMoney(inv.balancePence)}` : 'the invoice'} to the number ending ${(c?.phone ?? ctx.callerPhone).slice(-3).split('').join(' ')}`;
    },
    async run(a, ctx) {
      const c = await backend.getCustomer(ctx.identity.customerId!);
      const url = await backend.paymentLink(ctx.identity.customerId!, a.invoice_id);
      const r = await sms(c?.phone ?? ctx.callerPhone, `${business.name}: pay securely here ${url}`, ctx);
      return { ok: true, ...textOutcome(r) };
    },
  }),
  tool({
    name: 'issue_refund',
    description: 'Refund a payment on the verified caller’s invoice (for example a double charge). Always needs the owner’s approval; the action asks them.',
    schema: z.strictObject({ invoice_id: z.string(), payment_id: z.string(), amount_pence: z.number(), reason: z.string() }),
    permission: 'owner',
    needsVerifiedCustomer: true,
    escalate: (a, ctx) => (a.amount_pence > business.policies.refundLimitPence ? 'blocked' : null),
    async describe(a, ctx) {
      const c = await backend.getCustomer(ctx.identity.customerId ?? '');
      return `Refund ${spokenMoney(a.amount_pence)} to ${c?.name ?? 'the caller'} (${a.reason})`;
    },
    async run(a, ctx) {
      const r = await backend.refundPayment(ctx.identity.customerId!, a.invoice_id, a.payment_id, a.amount_pence);
      return { ok: true, refund_id: r.refundId, tell_caller: 'The refund is done and usually shows in three to five working days.' };
    },
  }),

  // Business Mode: only for a verified business caller whose role includes finance.
  tool({
    name: 'money_owed',
    readOnly: true,
    scope: 'finance.read',
    description: 'For the business itself (a verified business caller): how much customers owe in total, and the biggest unpaid invoices.',
    schema: z.strictObject({}),
    permission: 'auto',
    describe: () => 'Total owed by customers',
    async run() {
      const all = await backend.allInvoices();
      const unpaid = all.filter((i) => i.balancePence > 0).sort((a, b) => b.balancePence - a.balancePence);
      const total = unpaid.reduce((n, i) => n + i.balancePence, 0);
      return { ok: true, total_owed: spokenMoney(total), unpaid_invoices: unpaid.length, biggest: unpaid.slice(0, 3).map((i) => ({ customer: i.customerName, owed: spokenMoney(i.balancePence) })) };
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
      const t = await backend.openTicket({ customerId: ctx.identity.customerId ?? undefined, summary: a.summary, severity: a.severity });
      await ctx.workforce.notifyOwner(`Complaint (${a.severity}) from ${ctx.callerPhone}: ${a.summary}`, ctx.callSid);
      return { ok: true, reference: t.id.slice(-4).toUpperCase().split('').join(' '), tell_caller: `${business.ownerName} will personally follow this up today.` };
    },
  }),

  // Sales
  tool({
    name: 'estimate_price',
    readOnly: true,
    description: 'A price range for a service from the price list, with what changes it.',
    schema: z.strictObject({ service_id: z.string() }),
    permission: 'auto',
    describe: (a, ctx) => `Estimate a price for ${serviceName(business, a.service_id)}`,
    async run(a, ctx) {
      const s = business.services.find((x) => x.id === a.service_id);
      if (!s) return { ok: false, error: `Unknown service. Use one of: ${serviceIds(business).join(', ')}` };
      return { ok: true, service: s.name, price: spokenPriceRange(s.fromPence, s.toPence), what_changes_it: s.description, survey_needed: s.id === 'boiler-install' };
    },
  }),
  tool({
    name: 'send_estimate_by_text',
    description: 'Text the caller a written price estimate.',
    schema: z.strictObject({ service_id: z.string(), mobile_number: z.string().nullable().describe('Null to use the number they are calling from') }),
    permission: 'confirm',
    describe: (a, ctx) => `Text an estimate for ${serviceName(business, a.service_id)} to ${a.mobile_number ?? 'the number they are calling from'}`,
    async run(a, ctx) {
      const s = business.services.find((x) => x.id === a.service_id);
      if (!s) return { ok: false, error: 'Unknown service.' };
      const price = s.fromPence === s.toPence ? `£${(s.fromPence / 100).toFixed(2)}` : `£${(s.fromPence / 100).toFixed(0)} to £${(s.toPence / 100).toFixed(0)}`;
      const to = a.mobile_number?.replace(/\s/g, '') || ctx.callerPhone;
      const r = await sms(to, `${business.name} estimate: ${s.name}, ${price}. ${s.description} Reply to book.`, ctx);
      return { ok: true, ...textOutcome(r) };
    },
  }),
];
}
