# airtext

A small, private clipboard bridge between a computer and a phone. Open it on both, scan a QR code once, and share text and images both ways — no app, no account, end-to-end encrypted.

**→ Try the live demo: [airtext.alkaiyali.com](https://airtext.alkaiyali.com/)** (camera access recommended for QR pairing)

![airtext workspace showing a verified connection and shared clipboard history](docs/airtext.png)

## Features

- **Pair by QR or code** — the computer hosts a temporary room with a QR code and an 8-character fallback code; the phone joins by scanning, typing the code, or opening the invite link.
- **Text and images, both ways** — paste or type up to 100,000 characters, or send a photo or screenshot (re-encoded to strip metadata and auto-compressed under 350 KB; animated images are sent as their first frame) from either device.
- **End-to-end encryption with a match check** — ephemeral ECDH (P-256) keys and AES-GCM seal every share on-device; both screens show the same match code and sharing stays locked until each person confirms it.
- **Local-only history** — per-room IndexedDB history keeps the last 100 items, with search, copy, per-item delete, and a Clear action that also asks the other screen to clear its copy.
- **Arrival feedback** — incoming items show a toast with Copy and View actions, optional auto-copy (only after the match code is confirmed), a vibration on phones, and a background-tab title count that never exposes content.
- **Installable PWA** — light and dark themes, a cached app shell for offline loading, and a mobile-first layout. Sharing still needs a connection.

## How pairing works

1. Choose **Use this computer**. A temporary room opens automatically and displays a QR code plus an 8-character fallback code.
2. Choose **Use this phone** on the phone and scan the QR, or enter the fallback code. The QR opens an invite link that joins the room automatically.
3. Once both browsers show **Connected**, compare the match code on both screens and choose **Codes match** on each. Sharing unlocks on that screen only after you confirm. If the codes differ, leave the room and start over.
4. Share text or an image from either composer. Incoming items appear in both histories; use **Copy** or turn on **Auto-copy incoming** on a device once you have confirmed the match code.
5. Each browser keeps its own bounded history in IndexedDB, scoped to the current room — a new room starts with a clean trail, and entries from other rooms stay hidden until rejoined. **Leave** wipes this browser's local history for every room, so use it before handing a device to someone else. The history is plaintext at rest (not encrypted in browser storage). Nothing is associated with an account.

![airtext pairing screen with a QR code and 8-character room code](docs/pairing.png)

## Privacy and limits

- **No server-side content storage.** Clipboard text and images are sealed on-device with AES-GCM under ephemeral ECDH (P-256) session keys derived with HKDF-SHA256, forwarded to the other live browser, and never persisted by the Worker. The relay still sees metadata (timing, size, IPs): treat rooms as private, not anonymous.
- **Match check before sharing.** Each screen shows the same match code once the secure channel is up, backed by a key-confirmation HMAC. Both people compare the code and confirm it on their own screen before sharing is enabled; if the codes differ, leave the room and start over. A new peer or rekey produces a new code and locks sharing again.
- **Ephemeral rooms.** Room codes are temporary bearer capabilities; an empty room closes after 30 minutes, and leaving the room or starting over closes the current connection. Keys are discarded when you leave (forward secrecy).
- **Invite links carry the room code** in the query string (`?join=CODE`). Codes are short-lived bearer tokens that expire with the room and are never cached by the service worker.
- **Two browsers per room.** One computer and one phone can be connected at a time (up to 4 sockets briefly during reconnect overlap; unidentified sockets are closed after 10s; a second live tab for the same device is refused).
- **Bounded local history.** Text entries are capped at 100,000 characters, images are auto-compressed under 350 KB, and each local history holds up to 100 entries per room (200 across rooms, oldest pruned). History is stored in plaintext in IndexedDB, with localStorage as a fallback.
- **Rate limits.** New rooms are limited per network: a burst of 30, then one more per minute. Joining or reconnecting to an existing room is never counted against room creation, though connection attempts to one room are throttled per network (a burst of 20, then one per second) so a code holder cannot churn upgrades. Clipboard items are limited to a burst of 3, then 1 per second per device; throttled items are resent automatically. Key exchanges and control messages have their own per-socket budgets, and abusive sockets are closed.
- **Browser permissions.** Camera and clipboard permissions are controlled by the browser. HTTPS is required by modern browsers for those APIs.

## Architecture

- **Client** — React 19 + TypeScript + Vite. Pairing screens are code-split so the initial download stays small (the service worker precaches both for offline use). Client crypto lives in `src/lib/crypto.ts`; room sync in `src/lib/roomClient.ts`; local history in `src/lib/historyStore.ts`.
- **Edge** — Cloudflare Workers Static Assets serve the Vite build. `worker/Room.ts` is one Durable Object per temporary room using the WebSocket Hibernation API: it relays signaling and encrypted payloads in memory, does not write clipboard content to Durable Object storage, and reaps idle rooms with storage alarms (survives eviction). `worker/Limiter.ts` is a Durable Object per normalized network that counts room creations only.
- **PWA** — A web app manifest and service worker cache the app shell network-first for offline loading; invite URLs and room sockets are never cached.
- **Tests** — Vitest covers crypto, history, room client, protocol validation, room behavior, image handling, QR scanning, and rate limiting.

## Local development

Requires Node.js 22.12 or newer (Wrangler 4 / ESLint 10).

```bash
npm install
npm run dev      # Vite UI only — no room relay
```

Camera and clipboard APIs require a secure context (localhost counts), but the Vite-only dev server has no Worker or room relay. To exercise the full pairing flow locally, build and run through Wrangler with local Durable Objects:

```bash
npm run build
npx wrangler dev
```

## Deploy to Cloudflare

```bash
npm install
npm run deploy
```

Before the first deploy, authenticate Wrangler with `npx wrangler login` and confirm that Durable Objects are available under the account's current free allocation. `wrangler.toml` serves the app from `airtext.alkaiyali.com` with `workers_dev` disabled; update the route if you deploy it under a different hostname.

## Checks

```bash
npm run build
npm test
npm run lint
```

CI also runs `npm audit --audit-level=high` on every push.
