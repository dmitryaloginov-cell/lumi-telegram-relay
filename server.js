// Telegram webhook -> Claude Code routine relay.
// No secrets in code: all values come from environment variables.
const http = require('http');

const {
  ROUTINE_FIRE_URL,          // https://api.anthropic.com/v1/claude_code/routines/<trig_id>/fire
  ROUTINE_TOKEN,             // per-routine bearer token (sk-ant-oat01-...)
  WEBHOOK_SECRET,            // same value as secret_token in Telegram setWebhook
  ALLOWED_CHAT_ID = '893843643',
  PORT = '10000',
} = process.env;

const MAX_TEXT = 60000;
const seen = new Map(); // update_id -> time, to drop Telegram retries
const SEEN_TTL_MS = 6 * 60 * 60 * 1000;

function remember(id) {
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > SEEN_TTL_MS) seen.delete(k);
  if (seen.has(id)) return false;
  seen.set(id, now);
  return true;
}

// At most 5 messages an hour from other people reach the routine (protects the routine's run limit).
let othersWindow = [];
function othersBudget() {
  const now = Date.now();
  othersWindow = othersWindow.filter(t => now - t < 60 * 60 * 1000);
  if (othersWindow.length >= 5) return false;
  othersWindow.push(now);
  return true;
}

function describeMedia(m) {
  const out = [];
  if (m.photo && m.photo.length) out.push(`photo file_id: ${m.photo[m.photo.length - 1].file_id}`);
  if (m.document) out.push(`document file_id: ${m.document.file_id} name: ${m.document.file_name || ''}`);
  if (m.voice) out.push(`voice file_id: ${m.voice.file_id} duration: ${m.voice.duration}s`);
  if (m.video) out.push(`video file_id: ${m.video.file_id}`);
  return out;
}

function chatOf(update) {
  const m = update.message || update.edited_message;
  if (m) return m.chat && m.chat.id;
  if (update.callback_query) return update.callback_query.message && update.callback_query.message.chat.id;
  if (update.message_reaction) return update.message_reaction.chat && update.message_reaction.chat.id;
  return undefined;
}

function buildText(update) {
  if (update.callback_query) {
    const q = update.callback_query, qm = q.message || {};
    return ['Telegram button press from Dima', `update_id: ${update.update_id}`,
      `callback_query_id: ${q.id}`, `button_data: ${q.data || ''}`,
      `message_id: ${qm.message_id}`, `message_text: ${qm.text || qm.caption || ''}`].join('\n').slice(0, MAX_TEXT);
  }
  if (update.message_reaction) {
    const r = update.message_reaction;
    const emoji = (r.new_reaction || []).map(x => x.emoji || x.custom_emoji_id || x.type).join(' ');
    return ['Telegram reaction from Dima', `update_id: ${update.update_id}`,
      `message_id: ${r.message_id}`, `reaction: ${emoji || '(removed)'}`].join('\n');
  }
  const m = update.message || update.edited_message;
  const lines = ['Telegram message from Dima'];
  lines.push(`update_id: ${update.update_id}`);
  lines.push(`message_id: ${m.message_id}`);
  lines.push(`date: ${new Date(m.date * 1000).toISOString()}`);
  if (update.edited_message) lines.push('edited: yes');
  lines.push(...describeMedia(m));
  if (m.caption) lines.push(`caption: ${m.caption}`);
  lines.push(`text: ${m.text || ''}`);
  const r = m.reply_to_message;
  if (r) {
    lines.push(`reply_to_message_id: ${r.message_id}`);
    lines.push(`reply_to_text: ${r.text || r.caption || ''}`);
  }
  const s = lines.join('\n');
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '\n[truncated]' : s;
}

async function fire(text) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(ROUTINE_FIRE_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${ROUTINE_TOKEN}`,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text }),
      });
      if (res.ok) {
        const j = await res.json().catch(() => ({}));
        console.log('fired', j.claude_code_session_id || '');
        return;
      }
      const retryable = res.status === 429 || res.status >= 500;
      console.log('fire failed', res.status, await res.text().catch(() => ''));
      if (!retryable) return;
      const ra = Number(res.headers.get('retry-after')) || attempt * 10;
      await new Promise(r => setTimeout(r, Math.min(ra, 120) * 1000));
    } catch (e) {
      console.log('fire error', e.message);
      await new Promise(r => setTimeout(r, attempt * 5000));
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET') { res.writeHead(200); return res.end('ok'); }
  if (req.method !== 'POST' || req.url !== '/telegram') { res.writeHead(404); return res.end(); }
  if (!WEBHOOK_SECRET || req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
    res.writeHead(401); return res.end();
  }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on('end', () => {
    res.writeHead(200); res.end('ok'); // answer Telegram at once
    let update;
    try { update = JSON.parse(body); } catch { return; }
    if (!remember(update.update_id)) return;
    if (!ROUTINE_FIRE_URL || !ROUTINE_TOKEN) { console.log('routine not configured'); return; }
    if (String(chatOf(update)) === String(ALLOWED_CHAT_ID)) return fire(buildText(update));
    // Someone else wrote to the bot: pass it on only so that Lumi can tell Dima.
    const m = update.message;
    if (!m || !m.chat || m.chat.type !== 'private' || !othersBudget()) return;
    const who = [m.from && m.from.first_name, m.from && m.from.last_name].filter(Boolean).join(' ');
    const r = m.reply_to_message;
    fire(['Telegram message from ANOTHER PERSON, not Dima. Do not reply to this person unless the inbox spec ' +
      '(section "Messages from other people") allows it for this exact reply; otherwise only tell Dima.',
      `chat_id: ${m.chat.id}`, `name: ${who}`, `username: ${(m.from && m.from.username) || ''}`,
      `message_id: ${m.message_id}`,
      `date: ${new Date(m.date * 1000).toISOString()}`, ...describeMedia(m),
      `text: ${m.text || m.caption || ''}`,
      ...(r ? [`reply_to_message_id: ${r.message_id}`, `reply_to_text: ${r.text || r.caption || ''}`] : [])
    ].join('\n').slice(0, MAX_TEXT));
  });
});

server.listen(Number(PORT), () => console.log('relay listening on', PORT));
