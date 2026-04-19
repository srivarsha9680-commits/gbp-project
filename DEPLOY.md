# GBP Assessment — Production Deploy Checklist

## Files
- `GBPAssessment.jsx` → your React component (drop into pages/ or app/ as needed)
- `api-ai-chat.js`   → the API route with in-process rate limiter

---

## 1. Environment variables
Create `.env.local` at your project root:
```
OPENAI_API_KEY=sk-...

# Rate limiting — optional overrides (defaults shown)
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=10
```
Never commit this file. Add to `.gitignore` if not already there.

---

## 2. API route placement

### Pages Router
Copy `api-ai-chat.js` → `pages/api/ai-chat.js`
The exported `handler` function is already correct for this.

### App Router
Copy the commented-out block at the bottom of `api-ai-chat.js`
into `app/api/ai-chat/route.js` (remove the `/* */` wrapper).
Also paste the store/helper functions above the `POST` export.

---

## 3. Rate limiting

The API route uses an **in-process sliding-window limiter** — no Redis, no
Upstash, no third-party dependencies. It works on any plain Node.js server.

**Defaults:** 10 requests per IP per 60-second window.
Change both values at any time via env vars without redeploying.

**How it works:**
Each IP maps to an array of request timestamps. On every hit, expired
timestamps are dropped and the remaining count is checked. The Map is
purged of dead entries every 60 seconds to keep memory flat.

**Response headers on every request:**
```
X-RateLimit-Limit: 10
X-RateLimit-Remaining: 7
```
**On 429:**
```
Retry-After: 42        ← exact seconds until oldest hit expires
```

**⚠️ pm2 cluster mode caveat:**
The store lives in-process. With `instances: N` in pm2, each worker has
its own store, so the effective limit per IP becomes `N × RATE_LIMIT_MAX`.
Two options:

- **Recommended for this app:** keep `instances: 1` (fork mode). A single
  Next.js process handles hundreds of concurrent users without issue.
- **If you need multiple workers later:** swap the `Map` for a Redis client
  inside `checkRateLimit`. The function signature is unchanged — only the
  read/write calls need updating.

---

## 4. Verify the 7 component fixes

| # | Fix | Location in component |
|---|-----|-----------------------|
| 1 | `SpinStyle` injects `@keyframes spin` — loading spinner now animates | `<SpinStyle />` in every phase |
| 2 | `chatSystemPrompt` useMemo depends on and uses `rawAnswers` + `insights` | `useMemo([scores, rawAnswers, insights])` |
| 3 | Chat auto-scrolls on new messages | `useEffect` on `[msgs, phase]` → `endRef.current?.scrollIntoView` |
| 4 | `ans`/`multi` cleared when landing on results via `lastScores` | `useState(() => lastScores ? {} : initData?.ans ?? {})` |
| 5 | Resume button uses `initData` from state, not a second `loadProgress()` call | intro phase resume handler |
| 6 | `confirmRestart` checks `ans`/`multi` state, not `loadProgress()` | `confirmRestart` function |
| 7 | Chat trim preserves first assistant message for context | `[next[0], ...next.slice(-(MAX-1))]` |

---

## 5. Quick smoke test before go-live

1. Complete the full 7-step wizard → confirm score appears
2. Click "Chat with GBP Expert AI" → send one message → confirm reply
3. Rapid-fire 11 requests to `/api/ai-chat` → confirm 429 on the 11th with `Retry-After` header
4. Reload mid-wizard → confirm "Resume" appears and restores correctly
5. Complete, then reload → confirm results page loads from localStorage
6. Click "Start Over" → confirm everything clears

---

## 6. OVH VPS — Nginx + pm2

### Nginx config
```nginx
location /api/ai-chat {
    proxy_pass         http://localhost:3000/api/ai-chat;
    proxy_read_timeout 60s;    # AI calls can be slow
    proxy_connect_timeout 10s;
    proxy_set_header   Host $host;
    proxy_set_header   X-Real-IP $remote_addr;
    # Forward real IP so rate limiter sees the client, not 127.0.0.1
    proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

### pm2 ecosystem file (`ecosystem.config.js`)
```js
module.exports = {
  apps: [{
    name:      "gbp-app",
    script:    "node_modules/.bin/next",
    args:      "start",
    instances: 1,          // fork mode — required for in-process rate limiter
    exec_mode: "fork",
    env: {
      NODE_ENV: "production",
      PORT:     3000,
    },
  }],
};
```

```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup   # auto-restart on server reboot
```
