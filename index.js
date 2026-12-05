require('dotenv').config();
const https = require('https');
const fs = require('fs');
const path = require('path');
const db = require('./db-setup');

const BOT_TOKEN = process.env.BOT_TOKEN;
const ALLOWED_USER_ID = Number(process.env.OWNER_ID || 7982111846);
const ADMIN_CHANNEL_ID = "-1003959503483";
const VIP_GROUP_ID = "-1003752247223";

if (!BOT_TOKEN) { console.error('Missing BOT_TOKEN'); process.exit(1); }

const agent = new https.Agent({ keepAlive: true, family: 4, timeout: 30000 });
const sessions = new Map();
const nowUtc = () => new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
const formatCardDate = () => {
  const d = new Date();
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${String(d.getUTCDate()).padStart(2,'0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')} UTC`;
};
const getSetting = (k) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(k) || {}).value || '';
const setSetting = (k, v) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, v);

function tgApi(method, body = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${BOT_TOKEN}/${method}`,
      method: 'POST',
      agent,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(raw);
          if (!j.ok) return reject(new Error(j.description || method));
          resolve(j.result);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function sendMsg(chat, text, extra = {}) {
  const chatId = typeof chat === 'object' ? chat.id : chat;
  const res = await tgApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
  const username = typeof chat === 'object' && chat.username ? `@${chat.username}` : null;
  const name = typeof chat === 'object' ? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || null) : null;
  db.prepare('INSERT INTO sent_logs (chat_id, chat_type, username, name, message_id, text_preview, sent_utc) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(chatId, typeof chat === 'object' ? chat.type : 'channel', username, name, res.message_id, String(text).replace(/<[^>]+>/g, '').slice(0, 120), nowUtc());
  return res;
}

const START_TEXT = [
  "🛡️ <b>WELCOME TO THE VIGIL</b>",
  "",
  "Unlock access to <b>The Vigil VIP Trading Community</b> and get exclusive market insights, trading indicators, and analysis.",
  "",
  "🔑 <b>How to Get VIP Access</b>",
  "",
  "1️⃣ Choose Your Platform from the options below.",
  "",
  "2️⃣ Register Using Our Link for your selected platform.",
  "",
  "3️⃣ Submit your UID (or Wallet Address for TxFlow) for verification.",
  "",
  "4️⃣ Get Verified and receive your VIP invite link.",
  "",
  "👇 Select your preferred platform below to get started."
].join("\n");

const PLATFORM_KB = {
  inline_keyboard: [
    [{ text: 'BloFin', callback_data: 'plat:BloFin' }, { text: 'TxFlow', callback_data: 'plat:TxFlow' }],
    [{ text: 'Bybit', callback_data: 'plat:Bybit' }, { text: 'OKX', callback_data: 'plat:OKX' }]
  ]
};
const BACK_KB = { inline_keyboard: [[{ text: 'Back', callback_data: 'back_home' }]] };

function platformPrompt(plat) {
  const url = getSetting(`link_${plat}`);
  if (plat === "TxFlow") {
    return `<b>Step 1:</b> Register using our referral link.\n\n🔗 <a href="${url}"><b>Sign Up on TxFlow</b></a>\n\n<b>Step 2:</b> Send your wallet address below.`;
  }
  return `🔹 <b>Step 1:</b> Create your account using our referral link.\n\n🔗 <a href="${url}"><b>Sign Up on ${plat}</b></a>\n\n🔹 <b>Step 2:</b> Enter your ${plat} UID below.`;
}

const reviewText = (plat) => `⏳ <b>Request Under Review</b>\n\nYour ${plat} request is under review. Once approved, you'll receive an invite link to join The Vigil VIP Community.`;
const alreadyMemberText = (plat) => `✅ <b>You're Already a Member!</b>\n\nYou're already approved for ${plat} and a member of The Vigil VIP Community.\n\nYou're all set! 🛡️`;

function buildAdminCard(row, statusLabel) {
  const prevCount = db.prepare('SELECT COUNT(*) AS c FROM signups WHERE telegram_id = ? AND id < ?').get(row.telegram_id, row.id).c;
  const fieldLabel = row.platform === 'TxFlow' ? 'Wallet address' : 'UID';
  const uname = row.username ? `@${row.username}` : 'N/A';
  const statusLine = statusLabel === 'APPROVED' ? '✅ Status: APPROVED' : statusLabel === 'REJECTED' ? '❌ Status: REJECTED' : '⏳ Status: PENDING';
  return [
    `🆕 <b>NEW SIGN-UP #${row.id}</b>`,
    '',
    `Platform: ${row.platform}`,
    `${fieldLabel}: <code>${row.uid_or_wallet}</code>`,
    `TradingView ID: <code>${row.tradingview_id}</code>`,
    '',
    '👤 <b>User Details</b>',
    `• Name: ${row.first_name || 'N/A'}`,
    `• Username: ${uname}`,
    `• Telegram ID: <code>${row.telegram_id}</code>`,
    '',
    `📅 Submitted: ${row.submitted_label || formatCardDate()}`,
    `🔄 Previous Requests: ${prevCount}`,
    '',
    statusLine
  ].join('\n');
}

function sendDocument(chatId, filePath, caption) {
  return new Promise((resolve, reject) => {
    const boundary = '----VigilBoundary' + Date.now();
    const fileData = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    const header = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${fileName}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`
    );
    const body = Buffer.concat([header, fileData, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const req = https.request({
      hostname: 'api.telegram.org', path: `/bot${BOT_TOKEN}/sendDocument`, method: 'POST', agent,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length }
    }, (res) => {
      let raw = ''; res.on('data', (c) => (raw += c));
      res.on('end', () => { try { const j = JSON.parse(raw); if (!j.ok) return reject(new Error(j.description)); resolve(j.result); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.write(body); req.end();
  });
}

async function handleExport(chat) {
  const XLSX = require('xlsx');
  const rows = db.prepare('SELECT id, telegram_id, username, first_name, platform, uid_or_wallet, tradingview_id, status, created_utc, reviewed_utc FROM signups ORDER BY id DESC').all();
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{ info: 'No sign-ups yet' }]), 'Sign-ups');
  const outPath = path.join(__dirname, `vigil-report-${new Date().toISOString().slice(0, 10)}.xlsx`);
  XLSX.writeFile(wb, outPath);
  const totalUsers = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  await sendDocument(chat.id, outPath, `Sign-ups: ${rows.length} | Users: ${totalUsers}`);
  fs.unlinkSync(outPath);
}

async function processDecision(sid, action, channelMsg) {
  const row = db.prepare('SELECT * FROM signups WHERE id = ?').get(sid);
  if (!row) return 'Signup not found';
  if (row.status !== 'Pending') return `Already ${row.status}`;

  if (action === 'approve') {
    db.prepare("UPDATE signups SET status = 'Approved', reviewed_utc = ? WHERE id = ?").run(nowUtc(), sid);
    const inv = await tgApi('createChatInviteLink', {
      chat_id: VIP_GROUP_ID,
      name: `VIP-${row.telegram_id}-${sid}`,
      member_limit: 1
    });
    await sendMsg(row.telegram_id, [
      '✅ <b>Approved!</b>',
      '',
      `Your <b>${row.platform}</b> registration has been verified.`,
      '',
      `🔗 <b>Your Private VIP Invite Link:</b>`,
      inv.invite_link
    ].join('\n'), { disable_web_page_preview: true });

    if (channelMsg) {
      await tgApi('editMessageText', {
        chat_id: channelMsg.chat.id,
        message_id: channelMsg.message_id,
        text: buildAdminCard(row, 'APPROVED'),
        parse_mode: 'HTML'
      }).catch(() => {});
    }
    return `Approved #${sid}`;
  } else {
    db.prepare("UPDATE signups SET status = 'Rejected', reviewed_utc = ? WHERE id = ?").run(nowUtc(), sid);
    await sendMsg(row.telegram_id, getSetting('rejected_msg').replace(/\{platform\}/g, row.platform));
    if (channelMsg) {
      await tgApi('editMessageText', {
        chat_id: channelMsg.chat.id,
        message_id: channelMsg.message_id,
        text: buildAdminCard(row, 'REJECTED'),
        parse_mode: 'HTML'
      }).catch(() => {});
    }
    return `Rejected #${sid}`;
  }
}

async function handleUpdate(u) {
  if (u.callback_query && u.callback_query.from && u.callback_query.message) {
    const cq = u.callback_query;
    const data = cq.data || '';

    if (data.startsWith('dec:')) {
      if ((String(cq.message?.chat?.id) !== String(ADMIN_CHANNEL_ID) && Number(cq.from.id) !== ALLOWED_USER_ID)) {
        return tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Owner only', show_alert: true }).catch(() => {});
      }
      const [, action, idStr] = data.split(':');
      try {
        const resTxt = await processDecision(Number(idStr), action, cq.message);
        await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: resTxt }).catch(() => {});
      } catch (e) {
        await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Error: ' + e.message, show_alert: true }).catch(() => {});
      }
      return;
    }

    if (cq.message.chat.type !== 'private') return;
    if ((data === 'set_rejected' || data.startsWith('set_link:')) && Number(cq.from.id) !== ALLOWED_USER_ID) return;
    await tgApi('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

    if (data === 'back_home') { sessions.delete(cq.from.id); return sendMsg(cq.message.chat, START_TEXT, { reply_markup: PLATFORM_KB }); }
    if (data.startsWith('plat:')) {
      const plat = data.split(':')[1];
      if (db.prepare("SELECT 1 FROM signups WHERE telegram_id = ? AND platform = ? AND status = 'Approved'").get(cq.from.id, plat)) return sendMsg(cq.message.chat, alreadyMemberText(plat));
      if (db.prepare("SELECT 1 FROM signups WHERE telegram_id = ? AND platform = ? AND status = 'Pending'").get(cq.from.id, plat)) return sendMsg(cq.message.chat, reviewText(plat));
      sessions.set(cq.from.id, { step: 'await_uid', platform: plat });
      return sendMsg(cq.message.chat, platformPrompt(plat), { reply_markup: BACK_KB, disable_web_page_preview: true });
    }
    if (data === 'set_rejected') { sessions.set(cq.from.id, { step: 'edit_rejected' }); return sendMsg(cq.message.chat, `Current Rejected message:\n\n${getSetting('rejected_msg')}\n\nSend new text:`, { reply_markup: BACK_KB }); }
    if (data.startsWith('set_link:')) { const plat = data.split(':')[1]; sessions.set(cq.from.id, { step: 'edit_link', platform: plat }); return sendMsg(cq.message.chat, `Current <b>${plat}</b> link:\n${getSetting(`link_${plat}`)}\n\nSend new URL:`, { reply_markup: BACK_KB, disable_web_page_preview: true }); }
    return;
  }

  if (!u.message || !u.message.text || !u.message.chat || !u.message.from) return;
  const msg = u.message;
  if (msg.chat.type !== 'private') return;

  const uid = msg.from.id, txt = msg.text.trim(), low = txt.toLowerCase();

  db.prepare('INSERT OR IGNORE INTO users (telegram_id, username, first_name, created_utc) VALUES (?, ?, ?, ?)').run(uid, msg.from.username || null, msg.from.first_name || null, nowUtc());

  if (low === '/start' || low === 'hi') {
    sessions.delete(uid);
    return sendMsg(msg.chat, START_TEXT, { reply_markup: PLATFORM_KB });
  }
  if (low === '/varexp') return handleExport(msg.chat);
  if (low === '/sent') {
    const logs = db.prepare('SELECT * FROM sent_logs ORDER BY id DESC LIMIT 15').all();
    return sendMsg(msg.chat, `<pre>${logs.length ? logs.map(r => `#${r.id} | ${r.sent_utc} | chat:${r.chat_id} | msg:${r.message_id} | ${r.text_preview}`).join('\n') : 'No logs yet.'}</pre>`);
  }
  if (low === '/settings') {
    sessions.delete(uid);
    return sendMsg(msg.chat, '⚙️ <b>Bot Settings</b>\n\nSelect what you want to edit:', {
      reply_markup: { inline_keyboard: [[{ text: 'Edit Rejected message', callback_data: 'set_rejected' }], [{ text: 'Edit BloFin Link', callback_data: 'set_link:BloFin' }, { text: 'Edit TxFlow Link', callback_data: 'set_link:TxFlow' }], [{ text: 'Edit Bybit Link', callback_data: 'set_link:Bybit' }, { text: 'Edit OKX Link', callback_data: 'set_link:OKX' }]] }
    });
  }
  if (low.startsWith('/approve ')) {
    const resTxt = await processDecision(Number(txt.split(/\s+/)[1]), 'approve', null).catch(e => 'Error: ' + e.message);
    return sendMsg(msg.chat, resTxt);
  }
  if (low.startsWith('/reject ')) {
    const resTxt = await processDecision(Number(txt.split(/\s+/)[1]), 'reject', null).catch(e => 'Error: ' + e.message);
    return sendMsg(msg.chat, resTxt);
  }

  const st = sessions.get(uid);
  if (!st) return;
  if (st.step === 'edit_rejected') { setSetting('rejected_msg', txt); sessions.delete(uid); return sendMsg(msg.chat, '✅ Rejected message updated.'); }
  if (st.step === 'edit_link') { setSetting(`link_${st.platform}`, txt); sessions.delete(uid); return sendMsg(msg.chat, `✅ <b>${st.platform}</b> link updated.`); }
  if (st.step === 'await_uid') {
    st.uidOrWallet = txt; st.step = 'await_tv'; sessions.set(uid, st);
    return sendMsg(msg.chat, '📊 <b>TradingView ID Required</b>\n\nPlease enter your <b>TradingView ID</b> to complete your registration and receive access to the <b>Private Indicator Suite</b>.', { reply_markup: BACK_KB });
  }
  if (st.step === 'await_tv') {
    const plat = st.platform, tvId = txt; sessions.delete(uid);
    if (db.prepare("SELECT 1 FROM signups WHERE telegram_id = ? AND platform = ? AND status = 'Approved'").get(uid, plat)) return sendMsg(msg.chat, alreadyMemberText(plat));

    const info = db.prepare("INSERT INTO signups (telegram_id, username, first_name, platform, uid_or_wallet, tradingview_id, status, created_utc) VALUES (?, ?, ?, ?, ?, ?, 'Pending', ?)").run(uid, msg.from.username || null, msg.from.first_name || null, plat, st.uidOrWallet, tvId, nowUtc());
    const row = db.prepare('SELECT * FROM signups WHERE id = ?').get(info.lastInsertRowid);
    row.submitted_label = formatCardDate();

    await sendMsg(msg.chat, reviewText(plat));
    await sendMsg(ADMIN_CHANNEL_ID, buildAdminCard(row, 'PENDING'), {
      reply_markup: {
        inline_keyboard: [[
          { text: 'Accept', callback_data: `dec:approve:${row.id}` },
          { text: 'Reject', callback_data: `dec:reject:${row.id}` }
        ]]
      }
    });
  }
}

let offset = 0;
async function pollLoop() {
  const init = await tgApi('getUpdates', { offset: -1 }).catch(() => []);
  if (init.length) offset = init[init.length - 1].update_id + 1;
  console.log('Vigil VIP Bot ONLINE | Owner:', ALLOWED_USER_ID, '| Channel:', ADMIN_CHANNEL_ID);
  while (true) {
    try {
      const updates = await tgApi('getUpdates', { offset, timeout: 25 });
      for (const u of updates) { offset = u.update_id + 1; await handleUpdate(u); }
    } catch (err) { console.error('Poll error:', err.message); await new Promise((r) => setTimeout(r, 3000)); }
  }
}
pollLoop();

process.on('unhandledRejection', (err) => console.error('[WARN] UnhandledRejection:', err?.message || err));
process.on('uncaughtException', (err) => console.error('[WARN] UncaughtException:', err?.message || err));
