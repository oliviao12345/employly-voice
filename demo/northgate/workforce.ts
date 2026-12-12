import type { ApprovalBroker } from '../../src/actions/approvals.js';
import { standardInstructions } from '../../src/agents/instructions.js';
import type { SmsSender } from '../../src/lib/sms.js';
import { localParts, spokenDateTime, spokenPhone } from '../../src/lib/spoken.js';
import { coreTools } from '../../src/orchestration/core-tools.js';
import { customerCaller, type CallerIdentity, type Employee, type Workforce } from '../../src/orchestration/types.js';
import { greetingFor } from '../../src/realtime/session.js';
import type { BusinessBackend } from './backend.js';
import { DEMO_APPROVED_CALLERS } from './demo.js';
import { ROLES, businessBrief } from './employees.js';
import { northgateTools } from './tools.js';

export interface NorthgateDeps {
  backend: BusinessBackend;
  sms: SmsSender;
  /** Where the owner's texts go (approvals, messages, summaries). Empty: dashboard only. */
  ownerPhone: string;
  /** Owner decisions and Business Mode approvals both go through the broker (dashboard button or a text reply). */
  approvals: ApprovalBroker;
  approvedCallers?: typeof DEMO_APPROVED_CALLERS;
}

/** The fictional demo business as a Workforce: the same interface Employly implements over a real workspace. */
export function northgateWorkforce(d: NorthgateDeps): Workforce {
  const b = d.backend.profile;
  const approved = d.approvedCallers ?? DEMO_APPROVED_CALLERS;
  const employees: Record<string, Employee> = Object.fromEntries(b.team.map((id) => [id, { ...ROLES[id], voice: b.voices[id], available: true }]));
  const tools = [...coreTools(Object.keys(employees)), ...northgateTools({ business: b, backend: d.backend, sms: d.sms })];
  const toOwner = (body: string, callSid: string) => (d.ownerPhone ? d.sms.send(d.ownerPhone, body, callSid) : Promise.resolve({ sent: false }));

  const w: Workforce = {
    id: b.id,
    businessName: b.name,
    ownerName: b.ownerName,
    first: 'receptionist',
    employees,
    tools,
    instructionsFor: (id) => standardInstructions(employees[id]!, w, businessBrief(b)),
    permissionFor: (name) => b.permissions?.[name],

    async identify(setup): Promise<CallerIdentity> {
      // Caller ID is routing, not authentication: a match only starts the step-up.
      const hit = approved.find((a) => a.number === setup.from);
      return hit ? { mode: 'business_pending', principalId: hit.principalId, scopes: [] } : customerCaller();
    },

    async openCall(setup, identity, now) {
      const known = identity.mode === 'customer' ? await d.backend.findCustomerByPhone(setup.from).catch(() => null) : null;
      return {
        greeting: greetingFor(b.name, employees.receptionist!.name, known?.firstName),
        knownCaller: known?.name,
        note:
          `Call details. It is ${spokenDateTime(now.toISOString(), b.timezone)}. ` +
          (setup.from ? `The caller is phoning from ${spokenPhone(setup.from)}. ` : 'The caller’s number is withheld. ') +
          (known ? `That number belongs to customer ${known.name}, but they are not verified until verify_caller succeeds.` : ''),
      };
    },

    transferCheck(now) {
      if (!d.ownerPhone) return { ok: false, reason: `There's no number set up for ${b.ownerName}.` };
      const { weekday, hour } = localParts(now, b.timezone);
      const h = b.transferHours;
      if (!h.days.includes(weekday) || hour < h.start || hour >= h.end) return { ok: false, reason: `${b.ownerName} isn't available right now (outside working hours).` };
      return { ok: true };
    },

    async verifyBusinessCaller(identity, callSid, waitMs) {
      const who = approved.find((a) => a.principalId === identity.principalId);
      if (!who) return null;
      // In Employly this is a push to the signed-in app; the demo shows it on the dashboard (or a text reply).
      const a = d.approvals.create({ callSid, employee: 'Business Mode', summary: `Is it you on this call? Approve to give it ${who.role} access` });
      // Only the owner's own phone gets the text version; everyone else approves on the dashboard.
      if (who.principalId === 'u-owner') await toOwner(`${b.name}: someone is calling from your approved number. If it's you, reply YES ${a.code}. If not, reply NO ${a.code}.`, callSid);
      const decision = await d.approvals.wait(a.id, waitMs);
      if (decision === 'pending') return 'pending';
      return decision === 'approved' ? { mode: 'business_verified', principalId: who.principalId, displayName: who.name, role: who.role, scopes: who.scopes } : null;
    },

    async takeMessage(m, callSid) {
      await d.backend.takeMessage(m);
      await toOwner(`${m.urgent ? 'URGENT message' : 'Message'} from ${m.name} (${m.callbackNumber}): ${m.message}`, callSid);
      return true;
    },

    async requestApproval(req, callSid) {
      await toOwner(`${b.name}: ${req.employee} asks: ${req.summary}. Reply YES ${req.code} or NO ${req.code}.`, callSid);
    },

    notifyOwner: toOwner,
    textCaller: (to, body, callSid) => d.sms.send(to, body, callSid),
  };
  return w;
}
