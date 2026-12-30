import type { z } from 'zod';
import type { Setup } from '../telephony/twilio/protocol.js';

/**
 * How much freedom an action has. Enforced in code (actions/gateway.ts), never left to the prompt.
 * - auto: done straight away.
 * - confirm: the details are read back and the caller must agree in a later turn.
 * - owner: the owner approves (in the app, or by text). The call carries on while they decide.
 * - blocked: never done on a call; the employee explains and offers a message instead.
 */
export type PermissionLevel = 'auto' | 'confirm' | 'owner' | 'blocked';

/**
 * Who is calling, as far as the business can tell. Caller ID is routing, never authentication:
 * - customer: everyone by default. Public information, and only their own records once verified as a customer.
 * - business_pending: the number is on the business's approved list, but nothing private is available until the
 *   person proves who they are (approval in the signed-in app, or a one-time code to an enrolled factor).
 * - business_verified: verified for this call, with exactly the scopes their role was given.
 */
export type CallerMode = 'customer' | 'business_pending' | 'business_verified';

export interface CallerIdentity {
  mode: CallerMode;
  /** The approved caller this number matched (business modes only). Never spoken, never sent to the model. */
  principalId?: string;
  /** How to address them once verified, e.g. "Olivia". */
  displayName?: string;
  /** e.g. "CEO", "Operations admin". */
  role?: string;
  /** Data categories and actions they may use, e.g. "finance.read". Empty until verified. */
  scopes: string[];
  /** The customer record this caller proved they own (customer mode). */
  customerId?: string;
}

export const customerCaller = (): CallerIdentity => ({ mode: 'customer', scopes: [] });

/** One employee as the phone line sees them. Comes from the business's live registry at call start, never hard-coded. */
export interface Employee {
  /** Stable role id, e.g. "receptionist", "accounts". */
  id: string;
  /** Spoken name, e.g. "Ava". */
  name: string;
  /** e.g. "Accounts Assistant". */
  title: string;
  /** What this employee is for, in one line (colleagues see it, so they know who to bring in). */
  remit: string;
  /** How they work, in their own words. */
  persona: string;
  /** The actions this employee may take. Enforced in code. */
  tools: string[];
  /** Short lines said while a slow action runs. */
  holdLines: string[];
  /** Conversation Relay voice string (ElevenLabs voice id with model and settings). */
  voice: string;
  /**
   * False when the employee is hired but can't help right now (paused, an integration disconnected, allowance used
   * up). They are listed so the receptionist can explain, but can't be brought in.
   */
  available: boolean;
  /** Why they're unavailable, in plain words for the caller. */
  unavailableReason?: string;
  /**
   * Can be asked a quick question (silent consultation, read-only actions) even when they can't take the call, e.g.
   * an Accounts Assistant who doesn't talk on the phone but can tell the receptionist whether invoices can be paid by card.
   */
  consultable?: boolean;
  /** What they may do and may not, in plain words. Spoken rules: they stay inside this and pass the rest to a colleague. */
  can?: string[];
  cannot?: string[];
  /** Who takes over what they cannot do. */
  passesTo?: string;
}

/** What an action can see and do. Built fresh by the session for every action, so permissions are always current. */
export interface ToolContext {
  workforce: Workforce;
  callSid: string;
  callerPhone: string;
  activeEmployee: string;
  identity: CallerIdentity;
  /** A customer proved they own a record (customer mode). */
  setVerifiedCustomer(id: string): void;
  /** Warm transfer: the colleague takes over the call in their own voice. */
  handoff(to: string, note: string): void;
  /** Silent consultation: ask a colleague a question; the current voice carries on with the answer. */
  consult(colleague: string, question: string): Promise<{ ok: boolean; answer?: string; error?: string }>;
  /** False (nothing happens) until the caller has said goodbye: an employee never hangs up first. */
  endCall(reason: string): boolean;
  transferToOwner(summary: string): { willTry: boolean; reason?: string };
  /** Step-up for a business caller: resolves once they approve in the app (or it's declined, or times out). */
  verifyBusinessCaller(): Promise<{ status: 'verified' | 'denied' | 'pending' | 'unavailable'; next?: string }>;
}

export type ToolResult = Record<string, unknown>;

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  permission: PermissionLevel;
  /** Customer-account actions: only after the caller is verified as the customer who owns the record. */
  needsVerifiedCustomer?: boolean;
  /** Business actions: the scope a verified business caller must hold, e.g. "finance.read". Denied to everyone else. */
  scope?: string;
  /** Safe to run during a silent consultation (read-only, no side effects). */
  readOnly?: boolean;
  /** A stricter level for some inputs (e.g. a refund over the business's limit is blocked). */
  escalate?(args: z.infer<S>, ctx: ToolContext): Promise<PermissionLevel | null> | PermissionLevel | null;
  /**
   * For 'confirm' actions: the details the caller's yes must match (e.g. time and email for a booking). Defaults to
   * every argument. Without it a model that rewords a free-text field on the second call never gets past the read-back.
   */
  confirmKey?(args: z.infer<S>): string;
  /** For actions that need a yes: a result here means it can't be done, so the caller is never asked to confirm it. */
  precheck?(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult | null> | ToolResult | null;
  /** Record-keeping the caller needn't hear about: if the reply before it already asked them something, say no more. */
  quiet?: boolean;
  /** Plain English: what this will do. Read back to the caller, shown to the owner and on the live timeline. */
  describe(args: z.infer<S>, ctx: ToolContext): Promise<string> | string;
  run(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
}

export function tool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** How a call opens: the greeting (with the AI disclosure) and the private note the model starts from. */
export interface CallOpening {
  greeting: string;
  /** Call details for the model only: the time, the caller's number, what's known about them. */
  note: string;
  knownCaller?: string;
}

export interface OwnerRequest {
  id: string;
  code: string;
  summary: string;
  employee: string;
}

/**
 * Everything the engine needs from a business: who's on the team, what they may do, and the few ways the call
 * reaches the business itself. Employly implements this over its own workspace, registry and action engine; the
 * synthetic demo implements it in memory. The engine never sees database or connector credentials.
 */
export interface Workforce {
  /** Stable id (cache key prefix). */
  id: string;
  businessName: string;
  /** How the owner is referred to on calls ("Chris", or "the team"). */
  ownerName: string;
  /** The employee who answers. */
  first: string;
  /** Hired employees, re-read at call start. */
  employees: Record<string, Employee>;
  tools: ToolDef<any>[];
  /** Stable instructions for one employee (nothing call-specific, so the prefix is cached between calls). */
  instructionsFor(employeeId: string): string;
  /** The business's own setting for an action, if it overrides the default. */
  permissionFor?(toolName: string): PermissionLevel | undefined;
  /** Who's calling (from the caller's number, within this workspace only). */
  identify(setup: Setup): Promise<CallerIdentity>;
  openCall(setup: Setup, identity: CallerIdentity, now: Date): Promise<CallOpening>;
  /** Can a person take the call now? */
  transferCheck(now: Date): { ok: true } | { ok: false; reason: string };
  /** Ask a business caller to approve this call in the app. Resolves with the new identity, or null if not approved. */
  verifyBusinessCaller?(identity: CallerIdentity, callSid: string, waitMs: number): Promise<CallerIdentity | null | 'pending'>;
  /** Fallback when the AI is unavailable: store a message for the owner. */
  takeMessage(m: { name: string; callbackNumber: string; message: string; urgent: boolean }, callSid: string): Promise<boolean>;
  /** Ask the owner to approve something (app notification, text, dashboard). */
  requestApproval(req: OwnerRequest, callSid: string): Promise<void>;
  /** Tell the owner something (a message, a transfer coming through, a summary). */
  notifyOwner(body: string, callSid: string): Promise<{ sent: boolean }>;
  /** Tell the caller something after the call (an approval that came late). */
  textCaller(to: string, body: string, callSid: string): Promise<{ sent: boolean }>;
}
