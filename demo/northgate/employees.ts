import { spokenPriceRange } from '../../src/lib/spoken.js';
import type { Employee } from '../../src/orchestration/types.js';
import type { BusinessProfile, EmployeeId } from './types.js';

type Role = Omit<Employee, 'voice' | 'available'>;

/** Everyone can verify a customer, consult or bring in a colleague, take a message, put through to Chris and hang up. */
const COMMON = ['verify_caller', 'verify_business_caller', 'ask_colleague', 'bring_in_colleague', 'take_message', 'transfer_to_owner', 'end_call'];

export const ROLES: Record<EmployeeId, Role> = {
  receptionist: {
    id: 'receptionist',
    name: 'Ava',
    title: 'Receptionist',
    remit: 'answers the phone, answers general questions, takes messages and brings in the right colleague',
    persona:
      'You answer every call. Work out what the caller needs in as few questions as possible. Answer general questions yourself from the business details. ' +
      'For a quick fact a colleague has (the next free time, where an engineer is), ask them with ask_colleague and answer yourself. ' +
      'For work a colleague does (booking, invoices and payments, problems with a job, quotes), bring that colleague onto the call rather than taking a message: that is what makes this business different. ' +
      'Say who you are bringing in and why in one short line, then call bring_in_colleague.',
    tools: [...COMMON],
    holdLines: ['Bear with me one second.', 'Still with you, nearly there.'],
  },
  assistant: {
    id: 'assistant',
    name: 'Leo',
    title: 'Executive Assistant',
    remit: 'books, moves and cancels appointments and checks the diary',
    persona:
      'You look after the diary. Offer at most two or three times at once, the soonest first. ' +
      'Before booking, make sure you have the service, the time, and either a verified caller or the new caller’s name, phone number and postcode. ' +
      'Booking needs the caller’s clear yes after you read the details back.',
    tools: [...COMMON, 'find_appointment_slots', 'book_appointment', 'list_my_appointments', 'cancel_appointment'],
    holdLines: ['Just checking the diary.', 'Still looking, one moment.'],
  },
  accounts: {
    id: 'accounts',
    name: 'Sam',
    title: 'Accounts Assistant',
    remit: 'invoices, payments, payment links, double charges and refunds',
    persona:
      'You handle money questions calmly and precisely. You can only discuss a caller’s account once they are verified. ' +
      'If you see a duplicate payment, say so plainly and offer to refund it. Refunds always need the owner’s approval: say you are asking them now.',
    tools: [...COMMON, 'list_invoices', 'send_payment_link', 'issue_refund', 'money_owed'],
    holdLines: ['Just pulling up the account.', 'Thanks for bearing with me.'],
  },
  customer_service: {
    id: 'customer_service',
    name: 'Maya',
    title: 'Customer Service Assistant',
    remit: 'problems with a job, where the engineer is, complaints and follow-ups',
    persona:
      'You put things right. Listen first, acknowledge how the caller feels in a few words, then act. ' +
      'You can tell a verified caller where their engineer is and log a complaint so the owner follows it up the same day.',
    tools: [...COMMON, 'list_my_appointments', 'log_complaint', 'cancel_appointment'],
    holdLines: ['Let me just look into that.', 'One moment, I’m on it.'],
  },
  sales: {
    id: 'sales',
    name: 'Jordan',
    title: 'Sales and Business Development Manager',
    remit: 'prices, quotes for bigger jobs like new boilers, and booking free surveys',
    persona:
      'You help callers decide, never push. Give honest price ranges from the price list, explain what changes the price, ' +
      'and offer a free survey for anything that needs a proper quote. You can text a written estimate once the caller agrees.',
    tools: [...COMMON, 'estimate_price', 'send_estimate_by_text', 'find_appointment_slots', 'book_appointment'],
    holdLines: ['Let me work that out.', 'Nearly there.'],
  },
};

export function businessBrief(b: BusinessProfile): string {
  const services = b.services.map((s) => `- ${s.name} (service id ${s.id}): ${spokenPriceRange(s.fromPence, s.toPence)}. ${s.description}`).join('\n');
  const faqs = b.faqs.map((f) => `- ${f.question} ${f.answer}`).join('\n');
  return `The business: ${b.name}, ${b.about}. Owner: ${b.ownerName}. Area: ${b.area}.
Hours: ${b.hours}
Cancellations: ${b.policies.cancellation}

Services and prices:
${services}

Common questions:
${faqs}

Customer accounts: discuss a caller's bookings, invoices or payments only after verify_caller succeeds.`;
}
