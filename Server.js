// server.js
const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios');

const app = express();
app.use(bodyParser.json());

// CONFIG via env
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN; // Bearer token (Graph API)
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID; // numeric id from Meta
const OWNER_PHONE = process.env.OWNER_PHONE || ''; // e.g. 237696971336 (no +)
const PORT = process.env.PORT || 3000;

// In-memory data structures (consider persisting on Redis for production)
const connectedUsers = new Set(); // stores digits string, ex: "2376..."
const pendingCodes = new Map(); // key: phone digits string, value: { code, expires }

// Cleanup expired codes every minute
setInterval(() => {
  const now = Date.now();
  for (const [phone, data] of pendingCodes.entries()) {
    if (data.expires <= now) {
      pendingCodes.delete(phone);
    }
  }
}, 60 * 1000);

// Helpers
function normalizeDigits(input) {
  if (!input) return null;
  const digits = String(input).replace(/\D/g, '');
  return digits || null;
}

async function sendTextMessage(toDigits, text) {
  const url = `https://graph.facebook.com/v17.0/${PHONE_NUMBER_ID}/messages`;
  const body = {
    messaging_product: 'whatsapp',
    to: toDigits,
    type: 'text',
    text: { body: text }
  };
  const headers = { Authorization: `Bearer ${WHATSAPP_TOKEN}` };
  const resp = await axios.post(url, body, { headers });
  return resp.data;
}

async function safeSendText(toDigits, text) {
  try {
    return await sendTextMessage(toDigits, text);
  } catch (e) {
    console.warn(`Failed to send message to ${toDigits}:`, e?.response?.data || e.message || e);
  }
}

// Webhook verification endpoint (GET)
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

// Webhook receiving endpoint (POST)
app.post('/webhook', async (req, res) => {
  try {
    const data = req.body;
    // quick ACK to Meta
    res.sendStatus(200);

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
              await safeSendText(targetDigits, `Ton code pour te connecter : ${code}`);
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
              const question = textBody.substring(textBody.indexOf(' ') + 1).trim();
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
app.get('/', (req, res) => res.send('WhatsApp Cloud bot running'));

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
