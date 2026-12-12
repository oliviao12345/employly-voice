import { elevenLabsVoice } from '../../src/lib/voice.js';
import type { Appointment, BusinessProfile, Customer, Invoice } from './types.js';

/**
 * A fictional business used for the demo and the tests. Phone numbers are Ofcom drama numbers (07700 900xxx),
 * reserved for fiction. Any resemblance to a real company is accidental.
 */
export const DEMO_BUSINESS: BusinessProfile = {
  id: 'northgate-heating',
  name: 'Northgate Heating and Plumbing',
  about: 'a family-run heating and plumbing company covering Bristol and Bath: boilers, radiators, leaks and annual services',
  ownerName: 'Chris',
  area: 'Bristol and Bath',
  timezone: 'Europe/London',
  hours: 'Monday to Friday, eight till six, and Saturday mornings nine till one. Emergency call-outs any time.',
  transferHours: { start: 8, end: 18, days: [1, 2, 3, 4, 5, 6] },
  services: [
    { id: 'boiler-service', name: 'Annual boiler service', fromPence: 8_900, toPence: 8_900, durationMinutes: 60, description: 'Safety check, clean and service of a gas boiler, with a certificate.' },
    { id: 'boiler-repair', name: 'Boiler repair', fromPence: 12_000, toPence: 45_000, durationMinutes: 120, description: 'Diagnose and fix a faulty boiler. Call-out and first hour £120, parts extra.' },
    { id: 'emergency-callout', name: 'Emergency call-out', fromPence: 15_000, toPence: 15_000, durationMinutes: 90, description: 'Same-day visit for no heating, no hot water or a leak. £150 including the first hour.' },
    { id: 'radiator', name: 'Radiator fitting or repair', fromPence: 9_500, toPence: 30_000, durationMinutes: 90, description: 'Bleed, balance, repair or replace radiators.' },
    { id: 'boiler-install', name: 'New boiler installation', fromPence: 220_000, toPence: 380_000, durationMinutes: 480, description: 'Supply and fit a new combi boiler with a ten-year warranty. Needs a free survey first.' },
    { id: 'survey', name: 'Free home survey', fromPence: 0, toPence: 0, durationMinutes: 45, description: 'A free visit to measure up and quote for a new boiler or system.' },
  ],
  faqs: [
    { question: 'Do you work weekends?', answer: 'Saturday mornings, and emergency call-outs any time.' },
    { question: 'Are you Gas Safe registered?', answer: 'Yes, every engineer is Gas Safe registered.' },
    { question: 'How do I pay?', answer: 'By card on the day, bank transfer, or a secure payment link by text.' },
    { question: 'Do you offer finance on new boilers?', answer: 'Yes, interest-free over twelve months, subject to status.' },
    { question: 'Where do you cover?', answer: 'Bristol, Bath and the villages in between.' },
  ],
  policies: {
    refundLimitPence: 50_000,
    cancellation: 'Free to cancel or move a booking up to 24 hours before.',
  },
  team: ['receptionist', 'assistant', 'accounts', 'customer_service', 'sales'],
  voices: {
    receptionist: elevenLabsVoice('Xb7hH8MSUJpSbSDYk0k2'), // Alice: clear, engaging, British
    assistant: elevenLabsVoice('onwK4e9ZLuTAKqWW03F9'), // Daniel: steady, British
    accounts: elevenLabsVoice('JBFqnCBsd6RMkjVDRZzb'), // George: warm, British
    customer_service: elevenLabsVoice('pFZP5JQG7iQjIQuC4Bku'), // Lily: confident, British
    sales: elevenLabsVoice('XB0fDUnXU5powFXDhCwa'), // Helen: British
  },
  speechHints: ['boiler', 'combi', 'radiator', 'Northgate', 'invoice', 'refund', 'Gas Safe', 'Bristol', 'Bath', 'postcode', 'Worcester Bosch', 'Vaillant'],
};

/**
 * Numbers on the business's approved list (Business Mode). Fictional (Ofcom drama range). A match only makes a
 * caller "business_pending": they still approve the call in the app before anything private is shared.
 */
export const DEMO_APPROVED_CALLERS = [
  { principalId: 'u-owner', number: '+447700900001', name: 'Chris', role: 'Owner', scopes: ['finance.read', 'calendar.read', 'calendar.act', 'support.read', 'team.read'] },
  { principalId: 'u-ops', number: '+447700900002', name: 'Sasha', role: 'Operations admin', scopes: ['calendar.read', 'calendar.act', 'support.read'] },
];

export interface DemoData {
  customers: Customer[];
  appointments: Appointment[];
  invoices: Invoice[];
}

/** Seed data, with dates relative to now so the demo always looks current. */
export function demoData(now = new Date()): DemoData {
  const day = (offset: number, hour: number, minute = 0) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() + offset);
    d.setUTCHours(hour, minute, 0, 0);
    return d.toISOString();
  };
  const customers: Customer[] = [
    { id: 'c1', name: 'Jamie Taylor', firstName: 'Jamie', phone: '+447700900123', postcode: 'BS3 1AB', address: '14 Ashton Road, Bristol' },
    { id: 'c2', name: 'Priya Shah', firstName: 'Priya', phone: '+447700900456', postcode: 'BA1 2CD', address: '3 Lansdown Crescent, Bath' },
    { id: 'c3', name: 'Morgan Ellis', firstName: 'Morgan', phone: '+447700900789', postcode: 'BS8 4QT', address: '22 Clifton Vale, Bristol' },
  ];
  const appointments: Appointment[] = [
    { id: 'a1', customerId: 'c1', serviceId: 'boiler-repair', start: day(-9, 9), engineer: 'Dan', status: 'done', notes: 'Replaced diverter valve.' },
    { id: 'a2', customerId: 'c2', serviceId: 'radiator', start: day(0, 13), engineer: 'Kerry', status: 'on_the_way' },
  ];
  const invoices: Invoice[] = [
    {
      id: 'i1',
      number: 'INV-1042',
      customerId: 'c1',
      issued: day(-9, 12),
      description: 'Boiler repair: diverter valve replaced',
      amountPence: 18_000,
      // Paid twice by mistake: the duplicate is what the Accounts Assistant spots.
      payments: [
        { id: 'p1', at: day(-8, 10), amountPence: 18_000, method: 'card ending 4421' },
        { id: 'p2', at: day(-8, 10, 2), amountPence: 18_000, method: 'card ending 4421' },
      ],
    },
    { id: 'i2', number: 'INV-1043', customerId: 'c2', issued: day(-20, 12), description: 'Annual boiler service', amountPence: 8_900, payments: [] },
    { id: 'i3', number: 'INV-1047', customerId: 'c3', issued: day(-12, 12), description: 'Two radiators replaced', amountPence: 42_000, payments: [{ id: 'p3', at: day(-11, 9), amountPence: 12_000, method: 'bank transfer' }] },
  ];
  return { customers, appointments, invoices };
}
