const test = require('node:test'), assert = require('node:assert'), http = require('http'), crypto = require('crypto');
const SECRET = 'test-secret';
process.env.WEBHOOK_SECRET_SHA256 = crypto.createHash('sha256').update(SECRET).digest('hex');
process.env.ROUTINE_TOKEN = 'x';
let status = 200, got = [];
const fake = http.createServer((q, s) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { got.push(JSON.parse(b).text); s.writeHead(status); s.end('{"claude_code_session_id":"s1"}'); }); });
let personal, pub;
test.before(async () => { await new Promise(r => fake.listen(0, r)); process.env.ROUTINE_FIRE_URL = `http://127.0.0.1:${fake.address().port}/`;
  personal = require('../api/telegram-personal'); pub = require('../api/telegram'); });
test.after(() => fake.close());
let n = 1;
async function call(h, body, { secret = SECRET, method = 'POST' } = {}) {
  const out = { code: 0, body: undefined };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; }, send(b) { out.body = b; return this; }, end() { return this; } };
  await h({ method, headers: { 'x-telegram-bot-api-secret-token': secret }, body }, res); return out;
}
const now = () => Math.floor(Date.now() / 1000);
const msg = (o = {}, chat = 893843643) => ({ update_id: n++, message: { message_id: 10, date: now(), text: 'да', chat: { id: chat, type: 'private' }, ...o } });
test('wrong or missing secret: 401, nothing passed on', async () => { got = []; assert.equal((await call(personal, msg(), { secret: 'no' })).code, 401); assert.equal((await call(personal, msg(), { secret: '' })).code, 401); assert.equal(got.length, 0); });
test('a reply from Dima arrives with both texts; a repeat is dropped', async () => { got = []; status = 200; const u = msg({ reply_to_message: { message_id: 9, text: 'вопрос' } });
  assert.equal((await call(personal, u)).code, 200); assert.equal((await call(personal, u)).code, 200); assert.equal(got.length, 1); assert.match(got[0], /personal bot[\s\S]*text: да[\s\S]*reply_to_text: вопрос/); });
test('button and reaction arrive', async () => { got = []; await call(personal, { update_id: n++, callback_query: { id: 'q', data: 'yes', message: { message_id: 5, chat: { id: 893843643 } } } });
  await call(personal, { update_id: n++, message_reaction: { message_id: 5, date: now(), chat: { id: 893843643 }, new_reaction: [{ emoji: '👍' }] } }); assert.match(got[0], /button_data: yes/); assert.match(got[1], /👍/); });
test('routine down: 500 keeps the message in the queue, the retry delivers it', async () => { got = []; status = 503; const u = msg(); assert.equal((await call(personal, u)).code, 500); status = 200; assert.equal((await call(personal, u)).code, 200); assert.equal(got.length, 2); });
test('still down after 10 minutes: Dima is told', async () => { status = 401; const r = await call(personal, msg({ date: now() - 700 })); assert.equal(r.code, 200); assert.equal(r.body.method, 'sendMessage'); assert.equal(r.body.chat_id, 893843643); assert.equal(r.body.reply_parameters.message_id, 10); status = 200; });
test('strangers: dropped on the personal bot, passed on marked on the public bot, 5 an hour', async () => { got = []; await call(personal, msg({}, 5)); assert.equal(got.length, 0); for (let i = 0; i < 7; i++) await call(pub, msg({ from: { first_name: 'A' } }, 5)); assert.equal(got.length, 5); assert.match(got[0], /ANOTHER PERSON/); });
test('GET shows readiness only', async () => { assert.equal((await call(personal, null, { method: 'GET' })).code, 200); });
