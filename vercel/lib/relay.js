// Telegram webhook -> Claude Code routine relay, as a Vercel Function: nothing runs between messages, so nothing sleeps.
// Telegram gets 200 only after the routine has accepted the message. Any other answer keeps the message in
// Telegram's own queue, and Telegram sends it again.
const crypto = require('crypto');

const FIRE_URL = process.env.ROUTINE_FIRE_URL
  || 'https://api.anthropic.com/v1/claude_code/routines/trig_015M5aRo4pQsQkGsC3K1N52r/fire';
const ALLOWED_CHAT_ID = process.env.ALLOWED_CHAT_ID || '893843643';
// SHA-256 of the random secret_token given to Telegram in setWebhook. The secret itself is stored nowhere in the code.
const SECRET_SHA256 = process.env.WEBHOOK_SECRET_SHA256 || '604946bfc959db2bc6c6fa216addab855d90ccb95010dd806071e761c99090e7';
const FIRE_TIMEOUT_MS = 25000;
const GIVE_UP_AFTER_S = 10 * 60; // after this, Dima is told instead of one more silent retry
const MAX_TEXT = 60000;

// Best effort: a warm instance remembers what it has already passed on.
const done = new Map();
const DONE_TTL_MS = 6 * 60 * 60 * 1000;
function markDone(id) {
  const now = Date.now();
  for (const [k, t] of done) if (now - t > DONE_TTL_MS) done.delete(k);
  done.set(id, now);
}

// At most 5 messages an hour from other people reach the routine (protects the routine's run limit).
let othersWindow = [];
function othersBudget() {
  const now = Date.now();
  othersWindow = othersWindow.filter(t => now - t < 60 * 60 * 1000);
  return othersWindow.length < 5;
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


function secretOk(header) {
  if (typeof header !== 'string' || !header) return false;
  const got = crypto.createHash('sha256').update(header).digest();
  const want = Buffer.from(SECRET_SHA256, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function fire(text) {
  if (!process.env.ROUTINE_TOKEN) return { ok: false, why: 'no ROUTINE_TOKEN' };
  try {
    const res = await fetch(FIRE_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.ROUTINE_TOKEN}`,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(FIRE_TIMEOUT_MS),
    });
    const body = await res.text().catch(() => '');
    if (res.ok) {
      let id = '';
      try { id = JSON.parse(body).claude_code_session_id || ''; } catch { /* the answer is not JSON */ }
      return { ok: true, id };
    }
    return { ok: false, why: `${res.status} ${body.slice(0, 300)}` };
  } catch (e) { return { ok: false, why: e.message }; }
}

function ageSeconds(update) {
  const m = update.edited_message ? { date: update.edited_message.edit_date } : (update.message || update.message_reaction);
  return m && m.date ? Date.now() / 1000 - m.date : Infinity; // a button press has no date
}

// Telegram runs a method written in the answer to its webhook, so no bot token is needed here.
function failureNotice(update) {
  const m = update.message || update.edited_message;
  const what = update.callback_query ? 'Нажатие кнопки до меня не дошло, нажми ещё раз.'
    : update.message_reaction ? 'Твоя реакция до меня не дошла, поставь ещё раз или ответь словом.'
      : 'Это сообщение до меня не дошло: пересылка сломалась. Пришли его ещё раз чуть позже, а если повторится, напиши мне в чат Claude.';
  const id = m ? m.message_id : (update.callback_query && update.callback_query.message && update.callback_query.message.message_id)
    || (update.message_reaction && update.message_reaction.message_id);
  const out = { method: 'sendMessage', chat_id: Number(ALLOWED_CHAT_ID), text: what };
  if (id) out.reply_parameters = { message_id: id, allow_sending_without_reply: true };
  return out;
}

// What to pass on: { text, dima } or null when the update is not for Lumi.
function route(update, via, personal) {
  const head = `Bot: ${via}. Reply through this same bot.\n`;
  if (String(chatOf(update)) === String(ALLOWED_CHAT_ID)) return { text: head + buildText(update), dima: true };
  // The personal bot serves Dima only: anything from anyone else is dropped.
  if (personal) return null;
  // Someone else wrote to the public bot: pass it on only so that Lumi can tell Dima.
  const m = update.message;
  if (!m || !m.chat || m.chat.type !== 'private' || !othersBudget()) return null;
  const who = [m.from && m.from.first_name, m.from && m.from.last_name].filter(Boolean).join(' ');
  const r = m.reply_to_message;
  return { dima: false, text: [`Bot: ${via}.`, 'Telegram message from ANOTHER PERSON, not Dima. Do not reply to this person unless the inbox spec ' +
    '(section "Messages from other people") allows it for this exact reply; otherwise only tell Dima.',
    `chat_id: ${m.chat.id}`, `name: ${who}`, `username: ${(m.from && m.from.username) || ''}`,
    `message_id: ${m.message_id}`,
    `date: ${new Date(m.date * 1000).toISOString()}`, ...describeMedia(m),
    `text: ${m.text || m.caption || ''}`,
    ...(r ? [`reply_to_message_id: ${r.message_id}`, `reply_to_text: ${r.text || r.caption || ''}`] : [])
  ].join('\n').slice(0, MAX_TEXT) };
}

function handler(via, personal) {
  return async (req, res) => {
    // GET tells whether the function is up and has its token; it shows no value.
    if (req.method === 'GET') return res.status(process.env.ROUTINE_TOKEN ? 200 : 503).send(process.env.ROUTINE_TOKEN ? 'ok' : 'no token');
    if (req.method !== 'POST') return res.status(405).end();
    if (!secretOk(req.headers['x-telegram-bot-api-secret-token'])) return res.status(401).end();
    const update = req.body;
    if (!update || typeof update !== 'object' || update.update_id === undefined) return res.status(200).end();
    const key = `${via}:${update.update_id}`;
    if (done.has(key)) return res.status(200).end();
    const job = route(update, via, personal);
    if (!job) return res.status(200).end();
    const r = await fire(job.text);
    if (r.ok) {
      markDone(key);
      if (!job.dima) othersWindow.push(Date.now());
      console.log('fired', r.id);
      return res.status(200).end();
    }
    console.error('fire failed', update.update_id, r.why);
    if (job.dima && ageSeconds(update) > GIVE_UP_AFTER_S) { markDone(key); return res.status(200).json(failureNotice(update)); }
    return res.status(500).end(); // stays in Telegram's queue
  };
}

module.exports = { handler };
