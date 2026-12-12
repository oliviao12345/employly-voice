import { randomUUID } from 'node:crypto';
import { localParts, spokenDateTime } from '../../src/lib/spoken.js';
import { demoData, type DemoData } from './demo.js';
import type { Appointment, BusinessProfile, Customer, Invoice, Message, Ticket } from './types.js';

export interface Slot {
  id: string;
  start: string;
  spoken: string;
}

export interface NewCustomerDetails {
  name: string;
  phone: string;
  postcode: string;
  address?: string;
}

export interface InvoiceView {
  id: string;
  number: string;
  description: string;
  amountPence: number;
  paidPence: number;
  balancePence: number;
  /** Payments that look like the same charge taken twice. */
  duplicatePayments: { paymentId: string; amountPence: number; at: string; method: string }[];
}

/**
 * Everything the employees can read or change about the business. The demo uses MemoryBackend; Employly plugs in
 * its own (calendar, accounts, CRM) behind the same interface. Every method that touches customer data takes the
 * customer id the caller was verified as: the backend never searches across customers for a caller.
 */
export interface BusinessBackend {
  readonly profile: BusinessProfile;
  findCustomerByPhone(phone: string): Promise<Customer | null>;
  verifyCustomer(name: string, postcode: string): Promise<Customer | null>;
  getCustomer(id: string): Promise<Customer | null>;
  findSlots(serviceId: string, opts: { day?: string; partOfDay?: 'morning' | 'afternoon' | 'any' }, now?: Date): Promise<Slot[]>;
  book(input: { slotId: string; serviceId: string; customerId?: string; newCustomer?: NewCustomerDetails; notes?: string }): Promise<Appointment>;
  appointmentsFor(customerId: string): Promise<Appointment[]>;
  cancelAppointment(customerId: string, appointmentId: string): Promise<Appointment | null>;
  invoicesFor(customerId: string): Promise<InvoiceView[]>;
  /** Every invoice, for the business itself (Business Mode only, behind the finance scope). */
  allInvoices(): Promise<(InvoiceView & { customerName: string })[]>;
  refundPayment(customerId: string, invoiceId: string, paymentId: string, amountPence: number): Promise<{ refundId: string }>;
  paymentLink(customerId: string, invoiceId: string): Promise<string>;
  takeMessage(m: Omit<Message, 'id' | 'at'>): Promise<Message>;
  openTicket(t: Omit<Ticket, 'id' | 'at'>): Promise<Ticket>;
}

const normPostcode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const normName = (s: string) => s.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();

/** Offset of a time zone from UTC at a given moment, in minutes. */
function tzOffsetMinutes(at: Date, timeZone: string): number {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return Math.round((asUtc - at.getTime()) / 60_000);
}

/** Wall-clock time in a time zone -> UTC ISO string. */
export function zonedIso(ymd: string, hour: number, minute: number, timeZone: string): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  const offset = tzOffsetMinutes(new Date(guess), timeZone);
  return new Date(guess - offset * 60_000).toISOString();
}

const WEEKDAY_TIMES: [number, number][] = [[8, 0], [10, 30], [13, 0], [15, 30]];
const SATURDAY_TIMES: [number, number][] = [[9, 0], [11, 0]];
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export class MemoryBackend implements BusinessBackend {
  readonly data: DemoData;
  readonly messages: Message[] = [];
  readonly tickets: Ticket[] = [];
  readonly refunds: { id: string; invoiceId: string; paymentId: string; amountPence: number; at: string }[] = [];

  constructor(readonly profile: BusinessProfile, data: DemoData = demoData()) {
    this.data = structuredClone(data);
  }

  async findCustomerByPhone(phone: string) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7) return null;
    return this.data.customers.find((c) => c.phone.replace(/\D/g, '') === digits) ?? null;
  }

  async verifyCustomer(name: string, postcode: string) {
    const pc = normPostcode(postcode);
    const n = normName(name);
    if (!pc || !n) return null;
    return (
      this.data.customers.find((c) => {
        if (normPostcode(c.postcode) !== pc) return false;
        const full = normName(c.name);
        const last = full.split(' ').at(-1)!;
        // Either the full name, or first + last as heard, or the surname alone with the right postcode.
        return n === full || n.includes(last) || full.includes(n);
      }) ?? null
    );
  }

  async getCustomer(id: string) {
    return this.data.customers.find((c) => c.id === id) ?? null;
  }

  async findSlots(serviceId: string, opts: { day?: string; partOfDay?: 'morning' | 'afternoon' | 'any' }, now = new Date()) {
    const service = this.profile.services.find((s) => s.id === serviceId);
    if (!service) return [];
    const tz = this.profile.timezone;
    const wantDay = opts.day ? DAY_NAMES.indexOf(opts.day.toLowerCase()) : -1;
    const taken = new Set(this.data.appointments.filter((a) => a.status !== 'cancelled').map((a) => a.start));
    const slots: Slot[] = [];
    for (let offset = 1; offset <= 14 && slots.length < 3; offset++) {
      const date = new Date(now.getTime() + offset * 86_400_000);
      const { weekday, ymd } = localParts(date, tz);
      if (weekday === 0) continue;
      if (wantDay >= 0 && weekday !== wantDay) continue;
      for (const [h, m] of weekday === 6 ? SATURDAY_TIMES : WEEKDAY_TIMES) {
        if (opts.partOfDay === 'morning' && h >= 12) continue;
        if (opts.partOfDay === 'afternoon' && h < 12) continue;
        const start = zonedIso(ymd, h, m, tz);
        if (taken.has(start)) continue;
        slots.push({ id: `slot_${start}`, start, spoken: spokenDateTime(start, tz) });
        if (slots.length >= 3) break;
      }
    }
    return slots;
  }

  async book(input: { slotId: string; serviceId: string; customerId?: string; newCustomer?: NewCustomerDetails; notes?: string }) {
    const start = input.slotId.replace(/^slot_/, '');
    if (Number.isNaN(Date.parse(start)) || Date.parse(start) < Date.now()) throw new Error('That time is no longer available.');
    if (this.data.appointments.some((a) => a.start === start && a.status !== 'cancelled')) throw new Error('That time has just been taken.');
    if (!this.profile.services.some((s) => s.id === input.serviceId)) throw new Error('Unknown service.');
    let customerId = input.customerId;
    if (!customerId) {
      if (!input.newCustomer) throw new Error('Need the caller’s details to book.');
      const c: Customer = {
        id: `c_${randomUUID().slice(0, 8)}`,
        name: input.newCustomer.name,
        firstName: input.newCustomer.name.split(' ')[0] ?? input.newCustomer.name,
        phone: input.newCustomer.phone,
        postcode: input.newCustomer.postcode,
        address: input.newCustomer.address ?? '',
      };
      this.data.customers.push(c);
      customerId = c.id;
    }
    const appt: Appointment = { id: `a_${randomUUID().slice(0, 8)}`, customerId, serviceId: input.serviceId, start, engineer: 'Dan', status: 'booked', notes: input.notes };
    this.data.appointments.push(appt);
    return appt;
  }

  async appointmentsFor(customerId: string) {
    return this.data.appointments.filter((a) => a.customerId === customerId);
  }

  async cancelAppointment(customerId: string, appointmentId: string) {
    const a = this.data.appointments.find((x) => x.id === appointmentId && x.customerId === customerId);
    if (!a || a.status !== 'booked') return null;
    a.status = 'cancelled';
    return a;
  }

  async invoicesFor(customerId: string) {
    return this.data.invoices.filter((i) => i.customerId === customerId).map((i) => view(i));
  }

  async allInvoices() {
    return this.data.invoices.map((i) => ({ ...view(i), customerName: this.data.customers.find((c) => c.id === i.customerId)?.name ?? 'Unknown' }));
  }

  async refundPayment(customerId: string, invoiceId: string, paymentId: string, amountPence: number) {
    const inv = this.data.invoices.find((i) => i.id === invoiceId && i.customerId === customerId);
    const pay = inv?.payments.find((p) => p.id === paymentId);
    if (!inv || !pay) throw new Error('Payment not found for this customer.');
    const left = pay.amountPence - (pay.refundedPence ?? 0);
    if (amountPence <= 0 || amountPence > left) throw new Error('Refund is more than was paid.');
    pay.refundedPence = (pay.refundedPence ?? 0) + amountPence;
    const refund = { id: `r_${randomUUID().slice(0, 8)}`, invoiceId, paymentId, amountPence, at: new Date().toISOString() };
    this.refunds.push(refund);
    return { refundId: refund.id };
  }

  async paymentLink(customerId: string, invoiceId: string) {
    const inv = this.data.invoices.find((i) => i.id === invoiceId && i.customerId === customerId);
    if (!inv) throw new Error('Invoice not found for this customer.');
    return `https://pay.example.com/${this.profile.id}/${inv.number}`;
  }

  async takeMessage(m: Omit<Message, 'id' | 'at'>) {
    const msg: Message = { ...m, id: `m_${randomUUID().slice(0, 8)}`, at: new Date().toISOString() };
    this.messages.push(msg);
    return msg;
  }

  async openTicket(t: Omit<Ticket, 'id' | 'at'>) {
    const ticket: Ticket = { ...t, id: `t_${randomUUID().slice(0, 8)}`, at: new Date().toISOString() };
    this.tickets.push(ticket);
    return ticket;
  }
}

function view(i: Invoice): InvoiceView {
  const net = (p: Invoice['payments'][number]) => p.amountPence - (p.refundedPence ?? 0);
  const paid = i.payments.reduce((s, p) => s + net(p), 0);
  // A second payment of the same amount within a day of another one is flagged as a likely duplicate.
  const duplicates = i.payments.filter((p, idx) =>
    net(p) > 0 && i.payments.slice(0, idx).some((q) => net(q) > 0 && q.amountPence === p.amountPence && Math.abs(Date.parse(q.at) - Date.parse(p.at)) < 86_400_000),
  );
  return {
    id: i.id,
    number: i.number,
    description: i.description,
    amountPence: i.amountPence,
    paidPence: paid,
    balancePence: i.amountPence - paid,
    duplicatePayments: duplicates.map((p) => ({ paymentId: p.id, amountPence: net(p), at: p.at, method: p.method })),
  };
}
