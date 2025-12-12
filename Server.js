// server.js (amélioré pour déploiement sur Render)

const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const axios = require('axios');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const app = express();

// Capture raw body for signature verification and parse JSON
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
  limit: '200kb'
}));

app.use(helmet());
app.use(morgan('combined'));

// CONFIG via env
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || ''; // Bearer token (Graph API)
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || ''; // numeric id from Meta
const OWNER_PHONE = process.env.OWNER_PHONE || ''; // e.g. 237696971336 (no +)
const APP_SECRET = process.env.APP_SECRET || ''; // optional: for X-Hub-Signature-256 verification
const PORT = process.env.PORT || 3000;

// Warnings if critical vars missing
if (!VERIFY_TOKEN) console.warn('WARN: VERIFY_TOKEN is not set.');
if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) console.warn('WARN: WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID not set.');

const axiosInstance = axios.create({ timeout: 10000 });

// In-memory structures (use Redis for production)
const connectedUsers = new Set();
const pendingCodes = new Map();

// Cleanup expired codes
setInterval(() => {
  const now = Date.now();
  for (const [phone, data] of pendingCodes.entries()) {
    if (data.expires <= now) pendingCodes.delete(phone);
  }
}, 60 * 1000);

function normalizeDigits(input) {
  if (!input) return null;
  const digits = String(input).replace(/\D/g, '');
  return digits || null;
}

async function sendTextMessage(toDigits, text) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) throw new Error('WhatsApp credentials not configured');
  const url = `https://graph.facebook.com/v17.0/${PHONE_NUMBER_ID}/messages`;
  const body = { messaging_product: 'whatsapp', to: toDigits, type: 'text', text: { body: text } };
  const headers = { Authorization: `Bearer ${WHATSAPP_TOKEN}` };
  const resp = await axiosInstance.post(url, body, { headers });
  return resp.data;
}

async function safeSendText(toDigits, text) {
  try {
    return await sendTextMessage(toDigits, text);
  } catch (e) {
    const fb = e?.response?.data;
    console.warn(`Failed to send message to ${toDigits}:`, fb || e.message || e);
    return null;
  }
}

async function sendWithRetry(toDigits, text, attempts = 2, delayMs = 1000) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await sendTextMessage(toDigits, text);
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}

const webhookLimiter = rateLimit({
  windowMs: 15 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false
});

function verifySignature(req) {
  if (!APP_SECRET) return true;
  const signature = req.headers['x-hub-signature-256'];
  if (!signature || !req.rawBody) return false;
  const [algo, hash] = signature.split('=');
  if (algo !== 'sha256') return false;
  const hmac = crypto.createHmac('sha256', APP_SECRET);
  hmac.update(req.rawBody);
  const expected = hmac.digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(hash, 'hex'));
}

// Webhook verification (GET)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode && token) {
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      console.log('WEBHOOK_VERIFIED');
      return res.status(200).send(challenge);
    } else {
      return res.sendStatus(403);
    }
  }
  res.sendStatus(400);
});

// Webhook receiver (POST)
app.post('/webhook', webhookLimiter, async (req, res) => {
  try {
    if (APP_SECRET && !verifySignature(req)) {
      console.warn('Invalid webhook signature');
      return res.sendStatus(403);
    }

    const data = req.body;
    res.sendStatus(200); // quick ack to Meta

    if (!data.entry) return;

    for (const entry of data.entry) {
      if (!entry.changes) continue;
      for (const change of entry.changes) {
        const value = change.value;
        if (!value || !value.messages) continue;

        for (const message of value.messages) {
          const from = message.from;
          const fromDigits = normalizeDigits(from);
          if (!fromDigits) continue;

          let textBody = '';
          if (message.type === 'text' && message.text && message.text.body) {
            textBody = String(message.text.body).trim();
          } else if (message.type === 'button' && message.button && message.button.text) {
            textBody = String(message.button.text).trim();
          } else {
            textBody = `[${message.type} message]`;
          }

          const lc = textBody.toLowerCase();

          // Owner-only commands
          if (fromDigits === normalizeDigits(OWNER_PHONE)) {
            if (lc.startsWith('@ajoute')) {
              const parts = textBody.split(' ').filter(Boolean);
              const targetRaw = parts[1];
              if (!targetRaw) {
                await safeSendText(fromDigits, 'Usage: @ajoute 2376XXXXXXXX');
                continue;
              }
              const targetDigits = normalizeDigits(targetRaw);
              if (!targetDigits) {
                await safeSendText(fromDigits, 'Numéro cible invalide.');
                continue;
              }
              const code = Math.random().toString(36).substring(2, 8).toUpperCase();
              pendingCodes.set(targetDigits, { code, expires: Date.now() + 10 * 60 * 1000 });
              await safeSendText(fromDigits, `Code généré pour ${targetDigits} : ${code} (10 min)`);
              sendWithRetry(targetDigits, `Ton code pour te connecter : ${code}`).catch(() => {});
              continue;
            }

            if (lc.startsWith('@spam')) {
              const parts = textBody.split(' ').filter(Boolean);
              const targetRaw = parts[1];
              if (!targetRaw) {
                await safeSendText(fromDigits, 'Usage: @spam 2376XXXXXXXX');
                continue;
              }
              const targetDigits = normalizeDigits(targetRaw);
              if (!targetDigits) {
                await safeSendText(fromDigits, 'Cible invalide.');
                continue;
              }
              for (let i = 0; i < 8; i++) {
                await safeSendText(targetDigits, 'ALERTE ALERTE ALERTE');
                await new Promise(r => setTimeout(r, 3000));
              }
              await safeSendText(fromDigits, 'Spam envoyé (8 messages).');
              continue;
            }
          }

          // @connecte
          if (lc.startsWith('@connecte')) {
            const parts = textBody.split(' ').filter(Boolean);
            const inputCode = parts[1];
            if (!inputCode) {
              await safeSendText(fromDigits, 'Donne le code : @connecte TONCODE');
              continue;
            }
            const now = Date.now();
            let matched = false;
            for (const [phone, data] of pendingCodes.entries()) {
              if (data.code === inputCode && now < data.expires && phone === fromDigits) {
                connectedUsers.add(fromDigits);
                pendingCodes.delete(phone);
                await safeSendText(fromDigits, 'Connecté ! Tu peux utiliser toutes les commandes 🔥');
                matched = true;
                break;
              }
            }
            if (!matched) {
              await safeSendText(fromDigits, 'Code invalide ou expiré.');
            }
            continue;
          }

          // Commands for connected users or owner
          if (connectedUsers.has(fromDigits) || fromDigits === normalizeDigits(OWNER_PHONE)) {
            if (lc.startsWith('@info')) {
              await safeSendText(fromDigits, `Commandes: @info, @random, @meme, @voix, @poll, @roulette, @connecte`);
              continue;
            }
            if (lc === '@random') {
              const funny = [
                'Qui a mangé mon dernier beignet ?',
                'Je suis le roi du groupe, qui conteste ?',
                'Le premier qui lit ça est un ouf !',
                'Zama King est dans la place 🔥'
              ];
              await safeSendText(fromDigits, funny[Math.floor(Math.random() * funny.length)]);
              continue;
            }
            if (lc === '@meme') {
              await safeSendText(fromDigits, 'Voici un meme : https://i.imgur.com/abc123.jpg');
              continue;
            }
            if (lc === '@voix') {
              await safeSendText(fromDigits, 'Message vocal : Salut les gars, c’est Zama, le boss du groupe ! 🔥');
              continue;
            }
            if (lc.startsWith('@poll')) {
              const idx = textBody.indexOf(' ');
              const question = idx >= 0 ? textBody.substring(idx + 1).trim() : '';
              if (question) {
                await safeSendText(fromDigits, `Sondage : ${question}\nRépondez avec 1 ou 2 !`);
              } else {
                await safeSendText(fromDigits, 'Usage: @poll Question ici');
              }
              continue;
            }
            if (lc === '@roulette') {
              await safeSendText(fromDigits, `Le perdant c’est toi ou peut-être @${fromDigits} 😂`);
              continue;
            }
            if (lc === '@mode zama' || lc === '@zama on') {
              await safeSendText(fromDigits, 'Mode Zama activé ! Maintenant je parle comme Zama King 🔥');
              continue;
            }
            if (lc === '@zama off') {
              await safeSendText(fromDigits, 'Mode Zama désactivé.');
              continue;
            }
          }

          // Anti-spam basic
          if ((textBody && textBody.length > 1000) || ((/https?:\/\//i.test(textBody) || /wa\.me/i.test(textBody)) && textBody.split(' ').length > 20)) {
            await safeSendText(fromDigits, 'Pas de spam ni de liens suspects ici.');
            continue;
          }
        }
      }
    }
  } catch (e) {
    console.error('Webhook handler error:', e?.response?.data || e.message || e);
  }
});

// healthcheck
app.get('/', (req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

const server = app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

// graceful shutdown
function shutdown() {
  console.log('Shutting down...');
  server.close(() => {
    console.log('Server closed.');
    process.exit(0);
  });
  setTimeout(() => {
    console.error('Forcing shutdown');
    process.exit(1);
  }, 10000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
