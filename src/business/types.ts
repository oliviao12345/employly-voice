/** The employees a business can have on its phone line. */
export const EMPLOYEE_IDS = ['receptionist', 'assistant', 'accounts', 'customer_service', 'sales'] as const;
export type EmployeeId = (typeof EMPLOYEE_IDS)[number];

/**
 * How much freedom an action has. Enforced in code (policy/permissions.ts), never left to the prompt.
 * - auto: the employee just does it.
 * - confirm: the employee must read the details back and hear the caller agree, in a later turn, first.
 * - owner: the owner must approve (text message or dashboard). The call carries on while they decide.
 * - blocked: never done on a call; the employee explains and offers a message instead.
 */
export type PermissionLevel = 'auto' | 'confirm' | 'owner' | 'blocked';

export interface Service {
  id: string;
  name: string;
  /** Typical price range in pence. */
  fromPence: number;
  toPence: number;
  durationMinutes: number;
  description: string;
}

export interface BusinessProfile {
  id: string;
  name: string;
  /** One short line the receptionist can say about the business. */
  about: string;
  ownerName: string;
  area: string;
  timezone: string;
  /** Opening hours, written the way you'd say them. */
  hours: string;
  /** Hours (local, 24h) during which a warm transfer to the owner is tried. */
  transferHours: { start: number; end: number; days: number[] };
  services: Service[];
  faqs: { question: string; answer: string }[];
  policies: {
    /** Refunds up to this amount can be requested on a call (the owner still approves). Above it: blocked. */
    refundLimitPence: number;
    cancellation: string;
  };
  /** The employees this business has hired. The receptionist is always first. */
  team: EmployeeId[];
  /** ElevenLabs voice for each employee (Conversation Relay voice string). */
  voices: Record<EmployeeId, string>;
  /** Overrides of the default permission for any action. */
  permissions?: Partial<Record<string, PermissionLevel>>;
  /** Words the speech recogniser should expect. */
  speechHints: string[];
}

export interface Customer {
  id: string;
  name: string;
  firstName: string;
  phone: string;
  postcode: string;
  address: string;
}

export interface Appointment {
  id: string;
  customerId: string;
  serviceId: string;
  start: string;
  engineer: string;
  status: 'booked' | 'on_the_way' | 'done' | 'cancelled';
  notes?: string;
}

export interface Payment {
  id: string;
  at: string;
  amountPence: number;
  method: string;
  refundedPence?: number;
}

export interface Invoice {
  id: string;
  number: string;
  customerId: string;
  issued: string;
  description: string;
  amountPence: number;
  payments: Payment[];
}

export interface Message {
  id: string;
  at: string;
  name: string;
  callbackNumber: string;
  message: string;
  urgent: boolean;
}

export interface Ticket {
  id: string;
  at: string;
  customerId?: string;
  summary: string;
  severity: 'low' | 'medium' | 'high';
}
