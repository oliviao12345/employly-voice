/**
 * Turning data into words a voice reads naturally. Twilio's guidance for ElevenLabs voices: write numbers, money
 * and dates as words ("one hundred and eighty pounds", not "£180.00").
 */

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

export function numberToWords(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (n < 0) return `minus ${numberToWords(-n)}`;
  n = Math.floor(n);
  if (n < 20) return ONES[n]!;
  if (n < 100) return TENS[Math.floor(n / 10)]! + (n % 10 ? `-${ONES[n % 10]}` : '');
  if (n < 1000) {
    const rest = n % 100;
    return `${ONES[Math.floor(n / 100)]} hundred${rest ? ` and ${numberToWords(rest)}` : ''}`;
  }
  if (n < 1_000_000) {
    const rest = n % 1000;
    const head = `${numberToWords(Math.floor(n / 1000))} thousand`;
    if (!rest) return head;
    return `${head}${rest < 100 ? ' and ' : ' '}${numberToWords(rest)}`;
  }
  const rest = n % 1_000_000;
  return `${numberToWords(Math.floor(n / 1_000_000))} million${rest ? ` ${numberToWords(rest)}` : ''}`;
}

/** 18000 -> "one hundred and eighty pounds"; 8950 -> "eighty-nine pounds fifty". */
export function spokenMoney(pence: number): string {
  if (pence === 0) return 'free';
  const pounds = Math.floor(pence / 100);
  const p = pence % 100;
  const poundsWords = pounds ? `${numberToWords(pounds)} pound${pounds === 1 ? '' : 's'}` : '';
  if (!p) return poundsWords;
  return pounds ? `${poundsWords} ${numberToWords(p)}` : `${numberToWords(p)} pence`;
}

export function spokenPriceRange(fromPence: number, toPence: number): string {
  if (fromPence === toPence) return spokenMoney(fromPence);
  return `between ${spokenMoney(fromPence)} and ${spokenMoney(toPence)}`;
}

const ORDINAL_SPECIAL: Record<number, string> = { 1: 'first', 2: 'second', 3: 'third', 5: 'fifth', 8: 'eighth', 9: 'ninth', 12: 'twelfth' };

export function ordinal(n: number): string {
  if (ORDINAL_SPECIAL[n]) return ORDINAL_SPECIAL[n]!;
  if (n > 20 && n % 10 !== 0) return `${TENS[Math.floor(n / 10)]}-${ordinal(n % 10)}`;
  const w = numberToWords(n);
  return w.endsWith('y') ? `${w.slice(0, -1)}ieth` : `${w}th`;
}

function parts(iso: string, timeZone: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: 'numeric', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { weekday: p.weekday!, day: Number(p.day), month: p.month!, hour: Number(p.hour) % 24, minute: Number(p.minute) };
}

/** 10:30 -> "half past ten in the morning". */
export function spokenTime(hour: number, minute: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const next = (hour + 1) % 12 === 0 ? 12 : (hour + 1) % 12;
  const period = hour < 12 ? 'in the morning' : hour < 17 ? 'in the afternoon' : 'in the evening';
  if (minute === 0) return hour === 12 ? 'midday' : `${numberToWords(h12)} o'clock ${period}`;
  if (minute === 30) return `half past ${numberToWords(h12)} ${period}`;
  if (minute === 15) return `quarter past ${numberToWords(h12)} ${period}`;
  if (minute === 45) return `quarter to ${numberToWords(next)} ${period}`;
  return `${numberToWords(h12)} ${numberToWords(minute)} ${period}`;
}

/** "Tuesday the fifteenth of December at half past ten in the morning". */
export function spokenDateTime(iso: string, timeZone: string): string {
  const p = parts(iso, timeZone);
  return `${p.weekday} the ${ordinal(p.day)} of ${p.month} at ${spokenTime(p.hour, p.minute)}`;
}

export function spokenDate(iso: string, timeZone: string): string {
  const p = parts(iso, timeZone);
  return `${p.weekday} the ${ordinal(p.day)} of ${p.month}`;
}

/** Local wall-clock pieces, for logic such as opening hours. */
export function localParts(date: Date, timeZone: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: 'numeric', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return { weekday: weekdays.indexOf(p.weekday!), hour: Number(p.hour) % 24, ymd: `${p.year}-${p.month}-${p.day}` };
}

/** Digits read one by one: "+447700900123" -> "0 7 7 0 0, 9 0 0, 1 2 3" style grouping for read-backs. */
export function spokenPhone(e164: string): string {
  const national = e164.startsWith('+44') ? `0${e164.slice(3)}` : e164.replace(/^\+/, '');
  const d = national.replace(/\D/g, '').split('');
  const groups = d.length === 11 ? [d.slice(0, 5), d.slice(5, 8), d.slice(8)] : [d];
  return groups.map((g) => g.join(' ')).join(', ');
}

/** "INV-1042" -> "ten forty-two", the way people read reference numbers aloud. */
export function spokenInvoiceNumber(ref: string): string {
  const digits = ref.replace(/\D/g, '');
  if (digits.length !== 4) return digits.split('').join(' ');
  const pair = (p: string) => (p[0] === '0' ? `oh ${numberToWords(Number(p))}` : numberToWords(Number(p)));
  return `${pair(digits.slice(0, 2))} ${digits.slice(2) === '00' ? 'hundred' : pair(digits.slice(2))}`;
}
