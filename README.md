# lumi-telegram-relay

Forwards Telegram webhook updates to a Claude Code routine API trigger. No secrets in code.

- `vercel/`: the live version, Vercel Functions `/api/telegram` (public bot) and `/api/telegram-personal` (personal bot).
  Telegram gets 200 only after the routine has accepted the message; otherwise the message stays in Telegram's queue
  and is sent again. After 10 minutes of failures the person is told in the chat. One secret variable: `ROUTINE_TOKEN`.
  The webhook `secret_token` is checked by its SHA-256 (`WEBHOOK_SECRET_SHA256`). Tests: `cd vercel && npm test`.
- `server.js`: the previous version for Render, kept only until the switch to Vercel is checked.
