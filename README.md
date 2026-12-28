# Employly Voice

**One phone call. A whole AI workforce.**

Employly Voice turns the traditional AI receptionist into an intelligent voice gateway to an entire AI workforce.

Powered by **Twilio Conversation Relay**, the receptionist holds a natural phone conversation, works out what the caller needs, brings the right specialist AI employee onto the call (in their own voice), and carries out real business tasks in real time: booking jobs, finding a double charge, getting the owner's OK for a refund while the caller is still on the line.

Rather than answering and taking a message, Employly Voice is built to resolve the enquiry from start to finish, with permissions enforced in code, the owner in control, and a warm hand-over to a person whenever it's needed.

> Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1: The Voice AI Agent). Employly Voice is the conversation engine behind calls with [Employly](https://www.employly.ai) AI employees.

---

## Call it

**+44 333 011 7861** answers for **Northmere House**, a fictional wedding and events venue in Hertfordshire. It is Employly Voice running inside the Employly app, at any hour. Calls are recorded and transcribed.

**Amelia**, the AI receptionist, picks up. **James**, the AI events manager, takes over in his own voice for anything that needs him.

Try planning a wedding:

| Say | What happens |
|---|---|
| "Is the 19th of June next year free?" | Amelia checks the venue's connected calendar before answering. |
| "What would a Saturday cost for 100 guests, with classic catering and a drinks reception?" | An estimate worked out from the venue's stored prices, never by the model. |
| "Can I come and see it?" | Free viewing times are offered, read back and booked after your yes. |
| "Can you text me that?" or "Can you email me the details?" | A confirmation goes to the number you are calling from, or to the email address you confirm, with the address, parking and directions. |
| "Can we bring our own caterer?" or "Can you do a discount?" | Amelia brings in James, who records it for the manager and says how and when you will hear back. Neither of them can approve it. |
| "I booked a viewing earlier, is it in the diary?" | It is looked up by your number, and can be moved or cancelled after your yes. |

Please only book under a test name if you are just trying it out.

## The AI workforce behind the phone

[Employly](https://www.employly.ai) gives small businesses a team of AI employees, each with their own job, tools and permissions. In the Employly app they work day to day: answering email, running social media, chasing invoices, researching competitors and more. **Employly Voice is how that team takes part in a phone call.** The Receptionist answers, and the other employees join the call when their skills are needed.

This repository holds the voice engine and a standalone demo business, **Northgate Heating and Plumbing**, with the call versions of five employees. The names and examples from here down are the Northgate demo unless they say otherwise. The rest of Employly (the app, the web and mobile dashboards, the email, social and accounting integrations) is not part of this repository.

| Employee | Name in the Northgate demo | In the Employly app | On a call (in this repository) |
|---|---|---|---|
| **Receptionist** | Ava | Answers the business's phone line, takes messages and passes enquiries on. | Answers every call, recognises returning callers, answers general questions, checks who's calling, brings in the right colleague, takes messages, transfers to the owner. |
| **Executive Assistant** | Leo | Manages the owner's diary, inbox and daily briefing. | Finds times, books, moves and cancels appointments (after the caller confirms). |
| **Accounts Assistant** | Sam | Keeps track of invoices and payments, and chases unpaid ones. | Looks up a verified caller's invoices, spots double charges, texts payment links, and asks the owner to approve refunds. |
| **Customer Service Assistant** | Maya | Handles customer questions and complaints across email and chat. | Deals with problems with a job, where the engineer is, complaints and follow-ups. |
| **Sales and Business Development Manager** | Jordan | Follows up leads and turns enquiries into work. | Gives price guides, texts estimates for bigger jobs like new boilers, and books free surveys. |

```mermaid
flowchart TB
  Call(("Caller")) --> Ava["Ava<br/>Receptionist"]
  Ava -- "diary" --> Leo["Leo<br/>Executive Assistant"]
  Ava -- "bills and refunds" --> Sam["Sam<br/>Accounts Assistant"]
  Ava -- "problems and complaints" --> Maya["Maya<br/>Customer Service"]
  Ava -- "prices and quotes" --> Jordan["Jordan<br/>Sales and Business Development"]
  Ava -- "asks for a person" --> Owner(("Owner"))
  Leo & Sam & Maya & Jordan -. "can pass the caller on" .-> Ava
```

Employly also has a **Social Media Manager** and a **Market Research Analyst**. Their work happens in the app rather than on calls, so they don't join calls. Each employee on a call has their own voice, instructions and tools, and can only do their own job: the permission gate refuses anything outside it and names the colleague who can help.

## What happens on a call

| You say | What Employly Voice does |
|---|---|
| "I think I was charged twice" | **Ava** (Receptionist) checks who you are, then brings in **Sam** (Accounts). You hear Sam's voice, a different person, picking up exactly where you left off. |
| "Can you refund it?" | Sam finds the duplicate payment. Refunds need the owner's OK, so Chris gets a text ("Reply YES 4821") and a button on the live dashboard. **You don't wait on hold**: if Chris answers in seconds, Sam tells you; if not, Sam carries on and comes back with the news when it lands, or texts you after the call. |
| "Can I book a service too?" | **Leo** (Executive Assistant) offers the soonest times, reads the booking back and only books after your yes. |
| "Can I speak to someone?" / press 0 | A warm transfer to the owner, who gets a text summary first so you never repeat yourself. No answer? You're back with the AI team, same conversation. |

### A Northgate demo call, step by step

```mermaid
sequenceDiagram
  autonumber
  actor Caller
  participant T as Twilio Conversation Relay
  participant E as Employly Voice
  participant O as Owner (Chris)
  Caller->>T: rings the demo server's number
  T->>E: setup (CallSid, caller's number)
  T-->>Caller: "Hi, is that Jamie? ... it's Ava" (personalised greeting)
  Caller->>T: "I think I was charged twice"
  T->>E: prompt (transcribed speech)
  E-->>T: text: "Can I take your full name and postcode?"
  Caller->>T: "Jamie Taylor, BS3 1AB"
  Note over E: verify_caller, then bring_in_colleague(accounts)
  E->>T: config: switch to Sam's voice
  E-->>T: text: "Hi Jamie, it's Sam from accounts..."
  Caller->>T: "Can you refund it?"
  Note over E: finds the duplicate payment, the refund needs the owner
  E->>O: SMS: "Reply YES 6462 or NO 6462"
  E-->>T: text: "Still waiting to hear back from Chris."
  O->>E: "YES 6462" (or taps Approve on the dashboard)
  E-->>T: text: "That's done, Jamie..."
  Caller->>T: "Can I book a service too?"
  E->>T: config: switch to Leo's voice
  E-->>T: text: reads the booking back, books after the caller's yes
  E->>T: end (handoffData: hangup)
```

## Why it feels like talking to a person

Conversation Relay does speech recognition, the voice and turn-taking. The engine in [`src/realtime/session.ts`](src/realtime/session.ts) does the conversation:

```mermaid
stateDiagram-v2
  [*] --> Listening
  Listening --> Thinking: caller finishes speaking
  Thinking --> Speaking: first phrase ready (an "Mm-hm" first if slow)
  Thinking --> Thinking: caller adds more, so both parts are answered together
  Speaking --> Listening: reply finished
  Speaking --> Listening: caller cuts in, so stop and keep only what they heard
  Thinking --> Working: employee takes an action
  Working --> Thinking: result back (holding line if slow)
  Listening --> CheckIn: quiet line
  CheckIn --> Listening: caller speaks
  CheckIn --> [*]: still quiet, so goodbye
```

- **Interruptions, handled properly.** Cut in and generation stops at once. The engine keeps exactly what you heard (Twilio's `utteranceUntilInterrupt`), so the next reply doesn't repeat itself or assume you heard the rest.
- **No double answers.** Add to what you said before the reply starts ("…and the radiators are cold") and the half-made answer is dropped; both parts are answered together.
- **Semantic turn-taking.** Twilio Turn Detection waits for the end of your thought, not the first pause ("my postcode is… B S 3…").
- **Natural, steady voices.** Each employee has their own ElevenLabs voice. The engine's default is v4 at stability 0.45 (`-v4-0.45_0.8`), and the live Employly line uses `v3_conversational`. The default is expressive enough to sound like a person, steady enough not to swing between sentences. Text reaches the voice in whole phrases rather than word fragments, and prices, dates and reference numbers are written the way people say them ("one hundred and eighty pounds", "invoice ten forty-two").
- **A team you can hear.** When the receptionist checks with a colleague, the caller hears it ("Let me just check with Leo", "Leo says Tuesday at nine is free"). Employees who don't take calls (`consultable: true`) can still be asked a quick question with read-only actions, but never brought onto the line.
- **No dead air.** A short "Mm-hm, one sec" if the first word is slow, a fitting holding line during slow work ("Still waiting to hear back from Chris"), a gentle "Are you still there?" when the line goes quiet.
- **Graceful failure.** If the AI model is unavailable mid-call, the engine switches to a scripted message-taking flow: the caller is still helped and the owner still gets the message.
- **Resilient connection.** `applicationReconnect` keeps the call alive through a dropped WebSocket, and the conversation is restored by CallSid.

## Permissions enforced in code, not in the prompt

A caller's yes covers the details read back to them: a tool's `confirmKey` names which ones (time and email for a booking), so a reworded note doesn't loop back to another read-back, while a different time always needs a fresh yes.

A caller can say anything, and a model can be talked into anything, so every action goes through [`src/actions/gateway.ts`](src/actions/gateway.ts):

| Level | Examples | Rule |
|---|---|---|
| **Done straight away** | answer questions, find times, look up a verified caller's bookings | none |
| **Caller confirms first** | book, cancel, text a payment link | The details are read back, and the action runs only if it's asked for again **after the caller has spoken**. |
| **Owner's OK** | refunds | The owner approves by text reply or on the dashboard. The call carries on meanwhile. |
| **Not on calls** | refunds above the business's limit | Refused, and a message is offered instead. |

```mermaid
flowchart TD
  A["The AI asks to do something"] --> B{"Is it this employee's job?"}
  B -- no --> X1["Refused: names the colleague who can"]
  B -- yes --> C{"Account action and caller not verified?"}
  C -- yes --> X2["Refused: verify name and postcode first"]
  C -- no --> D{"Permission level"}
  D -- "Done straight away" --> Run["Runs"]
  D -- "Caller confirms first" --> E{"Asked again after the caller said yes?"}
  E -- no --> RB["Read back to the caller"]
  E -- yes --> Run
  D -- "Owner's OK" --> F["Text and dashboard request to the owner"]
  F -- "approved" --> Run
  F -- "declined" --> X3["Caller is told"]
  F -- "no answer yet" --> P["Call carries on, result announced when it lands"]
  D -- "Not on calls" --> X4["Refused, message offered"]
```

On top of that, each employee can only use their own tools (Sam can't book jobs; Ava can't see invoices), account actions need `verify_caller` to succeed first, and caller speech can't pose as the phone system's own notes.

## Architecture

```mermaid
flowchart LR
  Caller(("Caller")) -- phone call --> Twilio["Twilio Voice"]
  Twilio -- "POST /twilio/voice → TwiML" --> Server
  Twilio <-- "Conversation Relay WebSocket<br/>STT: Deepgram · TTS: ElevenLabs" --> Session
  subgraph Server["Employly Voice (Node.js)"]
    Session["CallSession<br/>turn engine"] --> Model["OpenAI Responses API<br/>(streamed)"]
    Session --> Gate["Permission gate"]
    Gate --> Tools["Employee actions"]
    Tools --> Backend["Business backend<br/>diary · invoices · CRM"]
    Gate --> Approvals["Owner approvals"]
  end
  Approvals -- "SMS: Reply YES 4821" --> Owner(("Owner"))
  Server -- "live events (SSE)" --> Dashboard["Live dashboard"]
  Owner -.-> Dashboard
  Session -- "end + handoffData" --> Twilio
  Twilio -- "Dial: warm transfer" --> Owner
```

- **Twilio Conversation Relay** answers, transcribes (Deepgram nova-3 with business-specific hints), speaks (ElevenLabs) and detects interruptions and turn ends.
- **`CallSession`** streams model output into Conversation Relay as phrases, switches voices with `config` messages when a colleague joins, and ends or hands over the call with an `end` message carrying `handoffData`.
- **OpenAI Responses API**: one shared conversation; each employee has their own stable instructions and tools (cached per employee). Nothing is stored on OpenAI's side (`store: false`).
- **Twilio Programmable Messaging**: owner approvals, confirmations and after-call summaries.

## Run it

Needs Node 22 or later, a Twilio number with Conversation Relay, and an OpenAI API key.

```bash
npm install
cp .env.example .env          # fill in the keys
npm test                      # the engine's tests (no network, no keys)
npm run simulate -- --script  # play the demo call in the terminal with the real model
npm run dev                   # serve on :8080
```

Point your Twilio number's voice webhook at `https://<your-host>/twilio/voice` and its messaging webhook at `https://<your-host>/twilio/sms` (for the owner's YES/NO replies). Open `https://<your-host>/dashboard?token=<DASHBOARD_TOKEN>` to watch calls live.

Texts are **off by default**: with `LIVE_SMS` unset, every text appears on the dashboard and nothing is sent.

## Project layout

```
src/                         the engine (published as a library; no business data)
  telephony/twilio/          Conversation Relay messages and TwiML
  realtime/session.ts        the turn engine: streaming, interruptions, handovers, silence, fallback, reconnects
  realtime/speech.ts         phrasing and cleaning text for the voice
  orchestration/types.ts     the Workforce a business plugs in: live employee registry, caller identity, actions
  orchestration/core-tools.ts silent consultation, warm transfer, messages, a person, business step-up, ending
  agents/                    OpenAI Responses API (streamed) and the voice rules every employee follows
  actions/gateway.ts         the permission gate: remit, caller mode and scopes, verification, confirm, owner, blocked
  actions/approvals.ts       owner approvals by app, dashboard or text reply
  events/events.ts           numbered call events (audit trail and live timeline)
demo/                        a fictional business (Northgate Heating and Plumbing) on the same interface
  northgate/                 its employees, actions, synthetic records and approved callers
  server.ts, dashboard/      a standalone server and live dashboard for the demo
test/                        engine tests with a scripted model and a fake Twilio socket
scripts/simulate.ts          talk to the engine in the terminal (--owner to call as the business owner)
```

Employly runs the same engine inside its own app: it supplies a Workforce built from the business's real hired employees and actions, and keeps its data, integrations and billing private.

## The two demo businesses

**Northgate Heating and Plumbing** is the one you can run from this repository. Customer phone numbers use Ofcom's drama range (07700 900xxx). Swap [`demo/northgate/demo.ts`](demo/northgate/demo.ts) for your own profile, or implement `BusinessBackend` ([`demo/northgate/backend.ts`](demo/northgate/backend.ts)) to connect a real diary and accounts system.

**Northmere House** is the one on the phone number above. Its live calendar, texts, emails and records are part of the private Employly app. [`demo/northmere`](demo/northmere) holds a simplified version of its price rules and call actions, which you can try in the terminal with [`scripts/simulate-northmere.ts`](scripts/simulate-northmere.ts).

## Licence

[MIT](LICENSE)
