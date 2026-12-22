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

// Fields that are already shown elsewhere or carry no content for Lumi.
const KNOWN = new Set(['message_id', 'message_thread_id', 'from', 'sender_chat', 'chat', 'date', 'edit_date',
  'text', 'caption', 'entities', 'caption_entities', 'reply_to_message', 'photo', 'document', 'voice', 'video',
  'video_note', 'sticker', 'animation', 'audio', 'contact', 'location', 'venue', 'poll', 'dice',
  'forward_origin', 'forward_from', 'forward_from_chat', 'forward_date', 'forward_sender_name',
  'forward_from_message_id', 'forward_signature', 'quote', 'external_reply', 'media_group_id',
  'has_media_spoiler', 'link_preview_options', 'is_topic_message', 'is_automatic_forward', 'author_signature']);

function describeMedia(m) {
  const out = [];
  if (m.photo && m.photo.length) out.push(`photo file_id: ${m.photo[m.photo.length - 1].file_id}`);
  if (m.document) out.push(`document file_id: ${m.document.file_id} name: ${m.document.file_name || ''} mime: ${m.document.mime_type || ''}`);
  if (m.voice) out.push(`voice file_id: ${m.voice.file_id} duration: ${m.voice.duration}s`);
  if (m.video) out.push(`video file_id: ${m.video.file_id} duration: ${m.video.duration}s`);
  if (m.video_note) out.push(`video_note (round video) file_id: ${m.video_note.file_id} duration: ${m.video_note.duration}s`);
  if (m.audio) out.push(`audio file_id: ${m.audio.file_id} duration: ${m.audio.duration}s title: ${m.audio.title || ''} performer: ${m.audio.performer || ''}`);
  if (m.animation) out.push(`animation (gif) file_id: ${m.animation.file_id}`);
  if (m.sticker) out.push(`sticker emoji: ${m.sticker.emoji || ''} set: ${m.sticker.set_name || ''} file_id: ${m.sticker.file_id}`);
  if (m.contact) out.push(`contact: ${[m.contact.first_name, m.contact.last_name].filter(Boolean).join(' ')} phone: ${m.contact.phone_number || ''}`);
  if (m.venue) out.push(`venue: ${m.venue.title || ''}, ${m.venue.address || ''}`);
  if (m.location) out.push(`location: ${m.location.latitude}, ${m.location.longitude}`);
  if (m.poll) out.push(`poll: ${m.poll.question} options: ${(m.poll.options || []).map(o => o.text).join(' | ')}`);
  if (m.dice) out.push(`dice ${m.dice.emoji}: ${m.dice.value}`);
  if (m.media_group_id) out.push(`media_group_id: ${m.media_group_id} (one of several files sent together)`);
  const fo = m.forward_origin;
  if (fo) {
    const who = (fo.sender_user && [fo.sender_user.first_name, fo.sender_user.last_name].filter(Boolean).join(' '))
      || fo.sender_user_name || (fo.chat && fo.chat.title) || (fo.sender_chat && fo.sender_chat.title) || '';
    out.push(`forwarded from: ${who} (${fo.type}), original date: ${fo.date ? new Date(fo.date * 1000).toISOString() : ''}`);
  }
  if (m.quote && m.quote.text) out.push(`quoted part of the replied message: ${m.quote.text}`);
  if (m.external_reply) out.push(`reply to a message from another chat: ${JSON.stringify(m.external_reply).slice(0, 1000)}`);
  const other = Object.keys(m).filter(k => !KNOWN.has(k));
  if (other.length) out.push(`other content: ${JSON.stringify(Object.fromEntries(other.map(k => [k, m[k]]))).slice(0, 2000)}`);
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
  // Threaded Mode: a message in a topic carries message_thread_id; the reply must carry it too.
  // Its reply_to_message is the topic's opening service message unless Dima really replied.
  let r = m.reply_to_message;
  if (m.message_thread_id) {
    lines.push(`message_thread_id: ${m.message_thread_id}`);
    if (r && r.forum_topic_created) { lines.push(`topic: ${r.forum_topic_created.name}`); r = null; }
  }
  if (r) {
    lines.push(`reply_to_message_id: ${r.message_id}`);
    lines.push(`reply_to_text: ${r.text || r.caption || ''}`);
    lines.push(...describeMedia(r).map(x => `reply_to ${x}`));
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
  // Two bots, one relay: /telegram is the public bot @lumisshinebot (Alena and other people),
  // /telegram-personal is the personal bot @lumisumbrabot (Dima only).
  const BOTS = { '/telegram': 'public bot @lumisshinebot', '/telegram-personal': 'personal bot @lumisumbrabot' };
  const via = BOTS[req.url];
  if (req.method !== 'POST' || !via) { res.writeHead(404); return res.end(); }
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
    const head = `Bot: ${via}. Reply through this same bot.\n`;
    if (String(chatOf(update)) === String(ALLOWED_CHAT_ID)) return fire(head + buildText(update));
    // The personal bot serves Dima only: anything from anyone else is dropped.
    if (req.url === '/telegram-personal') return;
    // Someone else wrote to the public bot: pass it on only so that Lumi can tell Dima.
    const m = update.message;
    if (!m || !m.chat || m.chat.type !== 'private' || !othersBudget()) return;
    const who = [m.from && m.from.first_name, m.from && m.from.last_name].filter(Boolean).join(' ');
    const r = m.reply_to_message;
    fire([`Bot: ${via}.`, 'Telegram message from ANOTHER PERSON, not Dima. Do not reply to this person unless the inbox spec ' +
      '(section "Messages from other people") allows it for this exact reply; otherwise only tell Dima.',
      `chat_id: ${m.chat.id}`, `name: ${who}`, `username: ${(m.from && m.from.username) || ''}`,
      `message_id: ${m.message_id}`,
      `date: ${new Date(m.date * 1000).toISOString()}`, ...describeMedia(m),
      `text: ${m.text || m.caption || ''}`,
      ...(r ? [`reply_to_message_id: ${r.message_id}`, `reply_to_text: ${r.text || r.caption || ''}`] : [])
    ].join('\n').slice(0, MAX_TEXT));
  });
});

// Render's free plan stops a service after 15 minutes without incoming requests, and since 18.12.2026
// a Telegram webhook request gets a 502 from Render instead of starting it again. So the service requests its
// own public address every 10 minutes from 07:00 to 24:00 Europe/Belgrade. It sleeps at night, because
// the workspace has 750 free hours a month for all its services. The workflow
// .github/workflows/wake.yml starts it in the morning and after a restart.
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
const KEEP_AWAKE_MS = 10 * 60 * 1000;

function awakeHours(d = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Belgrade', hour: '2-digit', hourCycle: 'h23' }).format(d));
  return h >= 7;
}

async function keepAwake() {
  if (!awakeHours()) return;
  try {
    const res = await fetch(SELF_URL, { signal: AbortSignal.timeout(30000) });
    await res.text();
    if (!res.ok) console.log('keep-awake failed', res.status);
  } catch (e) { console.log('keep-awake error', e.message); }
}

if (require.main === module) {
  server.listen(Number(PORT), () => console.log('relay listening on', PORT, SELF_URL ? '(keep-awake on)' : '(keep-awake off)'));
  if (SELF_URL) setInterval(keepAwake, KEEP_AWAKE_MS);
}

module.exports = { awakeHours };
