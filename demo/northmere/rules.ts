/** London wall-clock helpers (the engine has no dependency on Employly's core). */
const parts = (ms: number, tz: string) => {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
  const g = (t: string) => Number(f.find((p) => p.type === t)?.value ?? 0);
  return { y: g('year'), m: g('month'), d: g('day'), hh: g('hour'), mm: g('minute') };
};
const pad = (n: number) => String(n).padStart(2, '0');
export function utcToLocalIso(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}`;
}
/** "YYYY-MM-DDTHH:MM" in a time zone to UTC milliseconds. */
export function localIsoToUtc(local: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return NaN;
  const [y = 0, mo = 1, d = 1, hh = 0, mi = 0] = m.slice(1).map(Number);
  const guess = Date.UTC(y, mo - 1, d, hh, mi);
  const p = parts(guess, tz);
  const shown = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm);
  return guess - (shown - guess);
}

/**
 * Northmere House: the fictional wedding and events venue (Hertfordshire) used to demonstrate Employly's phone
 * receptionist at the Twilio Voice AI Hackathon. Everything a call may say about prices, dates and policies comes
 * from here (and from the calendar the demo stores), never from the model's imagination. All money is integer pence.
 * Pure functions only, so the same rules are tested without a phone, a database or a model.
 */

export const NORTHMERE = {
  name: 'Northmere House',
  receptionist: 'Amelia',
  timeZone: 'Europe/London',
  county: 'Hertfordshire',
  /** Office hours (the AI receptionist answers at any hour). */
  hours: { days: [1, 2, 3, 4, 5], open: '09:00', close: '17:00' },
  capacity: { wedding: 150, eveningReception: 200 },
  depositPercent: 25,
  musicEnds: '11 pm',
  viewingMinutes: 60,
} as const;

/** Day-of-week hire fees in pence (0 = Sunday). Saturday £6,000, Friday £4,500, Sunday £3,500, Monday to Thursday £3,000. */
export const HIRE_FEE_PENCE: Record<number, number> = { 0: 350_000, 1: 300_000, 2: 300_000, 3: 300_000, 4: 300_000, 5: 450_000, 6: 600_000 };
export const CATERING_PER_GUEST_PENCE = { classic: 7_500, premium: 11_000 } as const;
export const DRINKS_RECEPTION_PER_GUEST_PENCE = 1_800;

export type Catering = 'classic' | 'premium' | 'none' | 'external';

/** The venue's diary. Only these dates are known: anything else must be checked by the events manager. */
export type DateStatus = 'booked' | 'available';
export const SEEDED_DATES: Record<string, DateStatus> = {
  '2027-06-12': 'booked',
  '2027-06-13': 'available',
  '2027-06-19': 'available',
  '2027-06-25': 'available',
};
/** Viewings that always exist, whatever today's date (local "YYYY-MM-DDTHH:MM", Europe/London). */
export const SEEDED_VIEWINGS = ['2027-02-18T14:00', '2027-02-20T11:00'] as const;

export const isoDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
export const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();
export const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "Saturday 12 June 2027" */
export const longDate = (date: string) => {
  const [y = 0, m = 1, d = 0] = date.split('-').map(Number);
  return `${WEEKDAY[weekdayOf(date)]} ${d} ${MONTH[m - 1]} ${y}`;
};
/** "£6,000" or "£1,234.50" */
export const pounds = (pence: number) => {
  const p = Math.round(pence);
  const whole = Math.floor(p / 100).toLocaleString('en-GB');
  return `£${whole}${p % 100 ? `.${String(p % 100).padStart(2, '0')}` : ''}`;
};

export const hireFee = (date: string): number => HIRE_FEE_PENCE[weekdayOf(date)]!;

export interface EstimateInput {
  /** The wedding or event date, YYYY-MM-DD. */
  date: string;
  /** Guests for the day (ceremony, meal): 1 to 150. */
  guests: number;
  catering: Catering;
  drinksReception: boolean;
  /** Guests arriving for the evening reception, if any: 200 at most in total. Not charged: only checked against capacity. */
  eveningGuests?: number;
}

export interface EstimateLine {
  label: string;
  /** Pence. */
  amount: number;
  detail?: string;
}

export type Estimate =
  | {
      ok: true;
      date: string;
      guests: number;
      lines: EstimateLine[];
      /** Pence. */
      total: number;
      /** 25% of the estimate, in pence (rounded up to the penny). */
      deposit: number;
      /** Things that need a person before this is a real quotation. Empty for a plain estimate. */
      review: string[];
      notes: string[];
    }
  | { ok: false; error: string; review?: string[] };

/** An estimate from the stored prices: the venue hire for that weekday, catering and drinks per guest. Nothing is discounted or invented. */
export function estimateEvent(i: EstimateInput): Estimate {
  if (!isoDate(i.date)) return { ok: false, error: 'I need the date as day, month and year.' };
  if (!Number.isInteger(i.guests) || i.guests < 1) return { ok: false, error: 'I need a number of guests, at least one.' };
  if (i.guests > NORTHMERE.capacity.wedding) return { ok: false, error: `A wedding at Northmere House holds ${NORTHMERE.capacity.wedding} guests, so ${i.guests} is over what we can do.`, review: [`Asked for ${i.guests} guests; the limit is ${NORTHMERE.capacity.wedding}.`] };
  if (i.eveningGuests !== undefined && (!Number.isInteger(i.eveningGuests) || i.eveningGuests < 0 || i.eveningGuests > NORTHMERE.capacity.eveningReception)) return { ok: false, error: `The evening reception holds up to ${NORTHMERE.capacity.eveningReception} guests in total.` };
  if (i.eveningGuests !== undefined && i.eveningGuests < i.guests) return { ok: false, error: 'The evening total includes the day guests, so it can’t be fewer than them.' };
  const lines: EstimateLine[] = [{ label: `Venue hire, ${WEEKDAY[weekdayOf(i.date)]}`, amount: hireFee(i.date) }];
  const review: string[] = [];
  const notes = ['The bridal preparation suite is included.', 'Additional bar services are quoted separately.'];
  if (i.catering === 'classic' || i.catering === 'premium') lines.push({ label: `${i.catering === 'classic' ? 'Classic' : 'Premium'} catering`, amount: CATERING_PER_GUEST_PENCE[i.catering] * i.guests, detail: `${i.guests} guests at ${pounds(CATERING_PER_GUEST_PENCE[i.catering])}` });
  else if (i.catering === 'external') {
    review.push('Outside caterers need approval from the events manager first.');
    notes.push('This estimate has no catering in it, because outside caterers have to be approved.');
  }
  if (i.drinksReception) lines.push({ label: 'Drinks reception', amount: DRINKS_RECEPTION_PER_GUEST_PENCE * i.guests, detail: `${i.guests} guests at ${pounds(DRINKS_RECEPTION_PER_GUEST_PENCE)}` });
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return { ok: true, date: i.date, guests: i.guests, lines, total, deposit: Math.ceil((total * NORTHMERE.depositPercent) / 100), review, notes };
}

export interface Alternative {
  date: string;
  catering: Catering;
  drinksReception: boolean;
  guests: number;
  total: number;
  /** What differs from what was asked for, in plain words. */
  changes: string[];
}

/**
 * Ways to stay within a budget, using only dates the diary says are available and the stored prices. Ranked by how
 * little changes from what the caller wanted. Never suggests a discount: the answer is a different date, catering
 * level or guest count. An empty list means nothing fits, and the caller should be offered the events manager.
 */
export function alternativesWithin(o: { budget: number; guests: number; catering: Exclude<Catering, 'external' | 'none'>; drinksReception: boolean; wantedDate?: string; availableDates: string[] }): Alternative[] {
  const levels: ('premium' | 'classic')[] = ['premium', 'classic'];
  const build = (guestCounts: number[]): Alternative[] => {
    const out: Alternative[] = [];
    for (const date of o.availableDates)
      for (const catering of levels)
        for (const drinks of [true, false])
          for (const guests of guestCounts) {
            const e = estimateEvent({ date, guests, catering, drinksReception: drinks });
            if (!e.ok || e.total > o.budget) continue;
            const changes: string[] = [];
            if (o.wantedDate && date !== o.wantedDate) changes.push(`${longDate(date)} instead`);
            if (catering !== o.catering) changes.push(`${catering} catering instead of ${o.catering}`);
            if (drinks !== o.drinksReception) changes.push(drinks ? 'with the drinks reception' : 'without the drinks reception');
            if (guests !== o.guests) changes.push(`${guests} guests instead of ${o.guests}`);
            out.push({ date, catering, drinksReception: drinks, guests, total: e.total, changes });
          }
    return out;
  };
  const rank = (a: Alternative[]) => a.sort((x, y) => x.changes.length - y.changes.length || y.total - x.total || x.date.localeCompare(y.date));
  // Fewer guests is the last thing to suggest for a wedding: only when the date, catering and drinks can't fix it.
  const same = rank(build([o.guests]));
  if (same.length >= 2) return same.slice(0, 4);
  return [...same, ...rank(build(guestOptions(o.guests).filter((g) => g !== o.guests)))].slice(0, 4);
}
/** The guest count asked for, then smaller round steps down to 60% of it. */
const guestOptions = (n: number): number[] => [...new Set([n, ...[0.9, 0.8, 0.7, 0.6].map((f) => Math.max(1, Math.floor((n * f) / 5) * 5))])].filter((g) => g >= 1);

/* ───────── Viewings ───────── */

/** Weekday viewing times offered on a rolling basis (local time). */
export const VIEWING_TIMES = ['10:00', '11:00', '14:00', '15:00'] as const;
export const VIEWING_WINDOW_DAYS = 70;
const NO_VIEWINGS = new Set(['12-25', '12-26', '01-01']);

/** Free viewing start times from tomorrow for `VIEWING_WINDOW_DAYS`, plus the seeded ones that are still ahead, oldest first. */
export function viewingSlots(now: number, seeded: readonly string[] = SEEDED_VIEWINGS): string[] {
  const tz = NORTHMERE.timeZone;
  const today = utcToLocalIso(now, tz).slice(0, 10);
  const out = new Set<string>();
  for (let n = 1; n <= VIEWING_WINDOW_DAYS; n++) {
    const day = new Date(Date.parse(`${today}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const dow = weekdayOf(day);
    if (dow === 0 || dow === 6 || NO_VIEWINGS.has(day.slice(5))) continue;
    for (const t of VIEWING_TIMES) out.add(`${day}T${t}`);
  }
  // A viewing already in the past, or less than an hour away, can't be booked.
  for (const s of seeded) if (localIsoToUtc(s, tz) > now + 60 * 60_000) out.add(s);
  return [...out].sort();
}

/** "Thursday 18 February at 2pm" */
/** Make "2027-02-18 14:00", "2027-02-18T14:00:00" or "2027-02-18T14:00Z" into "2027-02-18T14:00". Anything else comes back empty. */
export function normaliseSlot(raw: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})(?::\d{2})?(?:\.\d+)?Z?$/.exec(raw.trim());
  return m ? `${m[1]}T${m[2]!.padStart(2, '0')}:${m[3]}` : '';
}

export function viewingText(start: string): string {
  const slot = normaliseSlot(start);
  if (!slot) return 'a time that could not be read';
  const [date = '', time = ''] = slot.split('T');
  const [h = 0, m = 0] = time.split(':').map(Number);
  const [, mo = 1, d = 0] = date.split('-').map(Number);
  const clock = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h >= 12 ? 'pm' : 'am'}`;
  return `${WEEKDAY[weekdayOf(date)]} ${d} ${MONTH[mo - 1]} at ${clock}`;
}

/* ───────── Business facts (the brain's source text) ───────── */

export const NORTHMERE_PRICE_LIST = [
  'Venue hire (the whole venue for the day): Saturday £6,000. Friday £4,500. Sunday £3,500. Monday to Thursday £3,000.',
  'Classic catering: £75 per guest. Premium catering: £110 per guest.',
  'Drinks reception: £18 per guest.',
  'Viewings are free. The bridal preparation suite is included in the hire.',
  'Additional bar services are quoted separately.',
].join('\n');

export const NORTHMERE_POLICIES = [
  'A 25% deposit secures an event. A viewing does not reserve a wedding date.',
  'External catering needs the events manager’s approval first.',
  'Outdoor ceremonies are permitted.',
  'Fireworks are not allowed.',
  'Music finishes at 11 pm.',
  'Prices are as listed: staff cannot offer unauthorised discounts.',
  'Bespoke quotations are reviewed by the events manager before they are given.',
].join('\n');

export const NORTHMERE_FAQS: { question: string; answer: string }[] = [
  { question: 'How many guests can Northmere House hold?', answer: 'Up to 150 guests for a wedding, and up to 200 for an evening reception.' },
  { question: 'What does it cost to hire the venue?', answer: 'Saturday is £6,000, Friday £4,500, Sunday £3,500 and Monday to Thursday £3,000. Catering is £75 a guest (classic) or £110 a guest (premium), and a drinks reception is £18 a guest.' },
  { question: 'Do you charge for viewings?', answer: 'No, viewings are free. A viewing does not reserve a date though, so a date is only held once the deposit is paid.' },
  { question: 'How much is the deposit?', answer: 'A 25% deposit secures your event.' },
  { question: 'Can we bring our own caterer?', answer: 'External catering needs approval from the events manager, so I would pass your request to them.' },
  { question: 'Can we have an outdoor ceremony?', answer: 'Yes, outdoor ceremonies are permitted.' },
  { question: 'Are fireworks allowed?', answer: 'No, fireworks are not allowed at Northmere House.' },
  { question: 'When does the music have to stop?', answer: 'Music finishes at 11 pm.' },
  { question: 'Is there somewhere to get ready on the day?', answer: 'Yes, the bridal preparation suite is included in the venue hire.' },
  { question: 'Do you offer a bar?', answer: 'Additional bar services are quoted separately, so the events manager would put that together for you.' },
  { question: 'Can you give us a discount?', answer: 'I can only quote the listed prices. If you would like something bespoke, the events manager reviews those personally.' },
  { question: 'When can I speak to someone?', answer: 'The events team is in Monday to Friday, 9am to 5pm. I am an AI receptionist and I am here at any hour, and I can book you a free viewing straight away.' },
];

/** The same text as one document, which is what the voice receptionist searches. */
export const NORTHMERE_ABOUT =
  'Northmere House is a luxury wedding and events venue in Hertfordshire. It holds up to 150 guests for a wedding and up to 200 for an evening reception, with a bridal preparation suite, outdoor ceremonies and a drinks reception. The events team is in Monday to Friday, 9am to 5pm.';
