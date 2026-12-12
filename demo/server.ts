import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import twilio from 'twilio';
import { WebSocketServer, type WebSocket } from 'ws';
import { ApprovalBroker } from '../src/actions/approvals.js';
import { OpenAIVoiceModel, summarise, type VoiceModel } from '../src/agents/model.js';
import { loadConfig, relayUrl, type Config } from '../src/config.js';
import { EventBus } from '../src/events/events.js';
import { TwilioSms, type SmsSender } from '../src/lib/sms.js';
import type { Workforce } from '../src/orchestration/types.js';
import { CallSession, SessionRegistry } from '../src/realtime/session.js';
import { parseInbound, type RelaySocket, type Setup } from '../src/telephony/twilio/protocol.js';
import { conversationRelayTwiml, dialOwnerTwiml, emptyTwiml, hangupTwiml } from '../src/telephony/twilio/twiml.js';
import { MemoryBackend, type BusinessBackend } from './northgate/backend.js';
import { DEMO_BUSINESS } from './northgate/demo.js';
import { northgateWorkforce } from './northgate/workforce.js';

export interface AppDeps {
  config: Config;
  backend: BusinessBackend;
  workforce: Workforce;
  model: VoiceModel;
  approvals: ApprovalBroker;
  events: EventBus;
  sms: SmsSender;
  sessions: SessionRegistry;
}

const DASHBOARD_HTML = readFileSync(fileURLToPath(new URL('./dashboard/index.html', import.meta.url)), 'utf8');

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('Body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const send = (res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
};
const xml = (res: ServerResponse, body: string) => send(res, 200, body, 'text/xml; charset=utf-8');

function sameSecret(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export function createApp(d: AppDeps) {
  const { config } = d;
  const publicUrl = (path: string) => new URL(path, config.PUBLIC_URL).toString();
  const business = d.backend.profile;

  /** Twilio signs every request with the account's auth token; anything unsigned is refused. */
  const signed = (req: IncomingMessage, params: Record<string, string>, url: string) => {
    if (!config.VALIDATE_TWILIO_SIGNATURE) return true;
    const sig = req.headers['x-twilio-signature'];
    return typeof sig === 'string' && !!config.TWILIO_AUTH_TOKEN && twilio.validateRequest(config.TWILIO_AUTH_TOKEN, sig, url, params);
  };

  const dashboardAllowed = (req: IncomingMessage, url: URL) => {
    if (!config.DASHBOARD_TOKEN) return false;
    const given = url.searchParams.get('token') ?? String(req.headers['x-dashboard-token'] ?? '');
    return sameSecret(given, config.DASHBOARD_TOKEN);
  };

  const relayTwiml = (greeting: string | undefined, parameters: Record<string, string>) =>
    conversationRelayTwiml({
      relayUrl: relayUrl(config),
      actionUrl: publicUrl('/twilio/connect-action'),
      voice: d.workforce.employees[d.workforce.first]!.voice,
      hints: business.speechHints,
      greeting,
      parameters,
      turnDetection: config.RELAY_TURN_DETECTION,
      echoFiltering: config.RELAY_ECHO_FILTERING,
    });

  const reconnectsAfterError = new Map<string, number>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        return send(res, 200, JSON.stringify({ name: 'Employly Voice', business: business.name, ok: true }), 'application/json');
      }

      // -------------------------------------------------------------- Twilio webhooks
      if (req.method === 'POST' && url.pathname.startsWith('/twilio/')) {
        const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
        if (!signed(req, params, publicUrl(url.pathname + url.search))) return send(res, 403, 'Forbidden');
        const callSid = params.CallSid ?? '';

        if (url.pathname === '/twilio/voice') {
          // An incoming call. Greet a known caller by first name; everything else happens on the WebSocket.
          const setup = { type: 'setup', callSid, from: params.From ?? '', to: params.To ?? '', customParameters: {} } as unknown as Setup;
          const identity = await d.workforce.identify(setup);
          const { greeting } = await d.workforce.openCall(setup, identity, new Date());
          return xml(res, relayTwiml(greeting, { greeting }));
        }

        if (url.pathname === '/twilio/connect-action') {
          // Conversation Relay has finished: we ended it on purpose (hang up or transfer), or something broke.
          let handoff: { action?: string; summary?: string } = {};
          try {
            handoff = JSON.parse(params.HandoffData || '{}');
          } catch {}
          const session = d.sessions.get(callSid);
          if (handoff.action === 'transfer' && config.OWNER_PHONE_NUMBER) {
            return xml(res, dialOwnerTwiml({ ownerPhone: config.OWNER_PHONE_NUMBER, callerId: config.TWILIO_PHONE_NUMBER || params.To || '', actionUrl: publicUrl('/twilio/dial-status') }));
          }
          if (handoff.action === 'hangup' || params.CallStatus === 'completed' || !session) {
            session?.closed('ended');
            return xml(res, hangupTwiml());
          }
          // Ended without us asking (a WebSocket failure): reconnect the same conversation once.
          const tries = (reconnectsAfterError.get(callSid) ?? 0) + 1;
          reconnectsAfterError.set(callSid, tries);
          if (tries > 1) {
            session.closed('connection lost');
            return xml(res, hangupTwiml());
          }
          return xml(res, relayTwiml('Sorry, the line dropped for a second. I’m still here.', { resume: 'reconnect' }));
        }

        if (url.pathname === '/twilio/dial-status') {
          const session = d.sessions.get(callSid);
          if (params.DialCallStatus === 'completed' || params.DialCallStatus === 'answered') {
            session?.closed('transferred to the owner');
            return xml(res, hangupTwiml());
          }
          // Nobody picked up: back to the AI team, same conversation.
          return xml(res, relayTwiml(undefined, { resume: 'transfer_failed' }));
        }

        if (url.pathname === '/twilio/sms') {
          // The owner approving or declining by text: "YES 4821" / "NO 4821". Only from the owner's number.
          if (config.OWNER_PHONE_NUMBER && params.From === config.OWNER_PHONE_NUMBER) {
            const reply = ApprovalBroker.parseReply(params.Body ?? '');
            if (reply) d.approvals.decide(reply.code, reply.decision, 'text message');
          }
          return xml(res, emptyTwiml());
        }

        if (url.pathname === '/twilio/status') {
          if (params.CallStatus === 'completed') d.sessions.get(callSid)?.closed('caller hung up');
          return xml(res, emptyTwiml());
        }
        return send(res, 404, 'Not found');
      }

      // -------------------------------------------------------------- live dashboard
      if (url.pathname.startsWith('/dashboard')) {
        if (!dashboardAllowed(req, url)) return send(res, 401, 'Add ?token=… (DASHBOARD_TOKEN) to open the dashboard.');
        if (req.method === 'GET' && url.pathname === '/dashboard') {
          return send(res, 200, DASHBOARD_HTML.replace('__BUSINESS__', JSON.stringify({ name: business.name, owner: business.ownerName, team: Object.values(d.workforce.employees).map((e) => ({ id: e.id, name: e.name, title: e.title })) })), 'text/html; charset=utf-8');
        }
        if (req.method === 'GET' && url.pathname === '/dashboard/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          for (const e of d.events.history()) res.write(`data: ${JSON.stringify(e)}\n\n`);
          const onEvent = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
          d.events.on('event', onEvent);
          const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
          req.on('close', () => {
            clearInterval(ping);
            d.events.off('event', onEvent);
          });
          return;
        }
        const m = url.pathname.match(/^\/dashboard\/approvals\/([\w-]+)$/);
        if (req.method === 'POST' && m) {
          const body = JSON.parse((await readBody(req)) || '{}') as { decision?: string };
          if (body.decision !== 'approved' && body.decision !== 'declined') return send(res, 400, 'decision must be approved or declined');
          const a = d.approvals.decide(m[1]!, body.decision, 'dashboard');
          return a ? send(res, 200, JSON.stringify(a), 'application/json') : send(res, 409, 'Already decided or not found');
        }
      }
      return send(res, 404, 'Not found');
    } catch (e) {
      console.error('[http]', e);
      if (!res.headersSent) send(res, 500, 'Server error');
    }
  });

  // ---------------------------------------------------------------- Conversation Relay WebSocket
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname !== '/relay' || !signed(req, {}, relayUrl(config) + url.search)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => onRelay(ws));
  });

  function onRelay(ws: WebSocket) {
    let session: CallSession | null = null;
    const relay: RelaySocket = {
      send: (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m)),
      close: () => ws.close(1000),
    };
    ws.on('message', async (raw) => {
      const msg = parseInbound(raw.toString());
      if (!msg) return;
      if (msg.type === 'setup') {
        const setup = msg;
        session = d.sessions.getOrCreate(setup.callSid, () => new CallSession(setup.callSid, {
          workforce: d.workforce,
          model: d.model,
          approvals: d.approvals,
          events: d.events,
          summarise: config.OPENAI_API_KEY
            ? (t) => summarise(config, `You summarise phone calls to ${business.name} for the owner, ${business.ownerName}. Three short lines, plain text: who called and why; what the AI team did; anything ${business.ownerName} needs to do.`, t)
            : undefined,
        }));
        await session.attach(relay, setup);
        return;
      }
      session?.handle(msg);
    });
    ws.on('close', () => {
      const s = session;
      if (!s) return;
      s.detach(relay);
      // Twilio reconnects within seconds if the drop wasn't the end of the call; otherwise the caller has gone.
      setTimeout(() => {
        if (!s.ended && d.sessions.get(s.callSid) === s && !s.connected) s.closed('caller hung up');
      }, 15_000);
    });
  }

  return server;
}

export function defaultDeps(config = loadConfig()): AppDeps {
  const events = new EventBus();
  const approvals = new ApprovalBroker();
  approvals.on('decided', (a) => events.publish({ kind: 'approval.decided', callSid: a.callSid, id: a.id, decision: a.status, by: a.decidedBy ?? '' }));
  const backend = new MemoryBackend(DEMO_BUSINESS);
  const sms = new TwilioSms(config, events);
  return {
    config,
    backend,
    workforce: northgateWorkforce({ backend, sms, ownerPhone: config.OWNER_PHONE_NUMBER, approvals }),
    model: new OpenAIVoiceModel(config),
    approvals,
    events,
    sms,
    sessions: new SessionRegistry(),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.loadEnvFile?.('.env');
  } catch {}
  const deps = defaultDeps();
  if (!deps.config.OPENAI_API_KEY) console.warn('OPENAI_API_KEY is not set: calls will fall back to taking messages.');
  createApp(deps).listen(deps.config.PORT, () => {
    console.info(`Employly Voice on :${deps.config.PORT}`);
    console.info(`  Twilio voice webhook: ${new URL('/twilio/voice', deps.config.PUBLIC_URL)}`);
    console.info(`  Live dashboard:       ${new URL('/dashboard', deps.config.PUBLIC_URL)}?token=…`);
  });
}
