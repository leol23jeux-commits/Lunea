// Rappel push la veille des règles. Appelé chaque jour par le cron Vercel (voir vercel.json).
import crypto from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const unb = (s) => Buffer.from(s, 'base64url');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();

function vapidAuth(endpoint) {
  const pub = unb(process.env.VAPID_PUBLIC);
  const key = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: process.env.VAPID_PRIVATE },
    format: 'jwk'
  });
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: process.env.VAPID_SUBJECT
  }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + process.env.VAPID_PUBLIC;
}

function encrypt(sub, text) {
  const ua = unb(sub.keys.p256dh), auth = unb(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(ua);
  const salt = crypto.randomBytes(16);
  const ikm = hmac(hmac(auth, secret), Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const hdr = Buffer.alloc(21);
  salt.copy(hdr);
  hdr.writeUInt32BE(4096, 16);
  hdr[20] = 65;
  return Buffer.concat([hdr, asPub, ct]);
}

const MSG = [
  ['Comment s’est passée ta journée ? 🌙', 'Prends 10 secondes pour la noter.', '/#jour'],
  ['Le savais-tu ? 📖', 'Un cycle de 21 à 35 jours est considéré comme normal.', '/#guide'],
  ['Un petit point sur toi 💜', 'Comment tu te sens ce soir ?', '/#jour'],
  ['Le savais-tu ? 📖', 'Bouger un peu peut soulager les crampes.', '/#guide'],
  ['Qu’est-ce qui t’a fait du bien aujourd’hui ? ✨', 'Écris-le dans ta note du jour.', '/#jour'],
  ['Le savais-tu ? 📖', 'Le fer (lentilles, épinards) aide pendant les règles.', '/#guide'],
  ['Une petite victoire aujourd’hui ? 🌟', 'Même toute petite, note-la.', '/#jour'],
  ['Le savais-tu ? 📖', 'Les premières années, les cycles sont souvent irréguliers : c’est courant.', '/#guide'],
  ['Hydratée, reposée ? 💧', 'Dis à Lunéa comment tu vas ce soir.', '/#jour'],
  ['Teste ta culture cycle 🧠', 'Un quiz vrai ou faux t’attend dans le Guide.', '/#guide']
];

export default async function handler(req, res) {
  const E = process.env;
  if (!E.CRON_SECRET || req.headers.authorization !== 'Bearer ' + E.CRON_SECRET) return res.status(401).end();
  if (!E.SUPABASE_URL || !E.SUPABASE_SERVICE_KEY || !E.VAPID_PUBLIC || !E.VAPID_PRIVATE || !E.VAPID_SUBJECT)
    return res.status(500).json({ error: 'Variables d’environnement manquantes' });
  if (req.query.mots) return mots(res, E);

  if (req.query.prot) return protections(res, E);

  const paris = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
  const now = new Date(), today = paris(now), tomorrow = paris(new Date(now.getTime() + 864e5));
  const H = { apikey: E.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + E.SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' };

  const r = await fetch(E.SUPABASE_URL + '/rest/v1/push_subs?or=(next_date.eq.' + tomorrow + ',daily.eq.true)&select=user_id,sub,last_sent,next_date,daily', { headers: H });
  if (!r.ok) { const t = await r.text(); console.error('Supabase', r.status, t); return res.status(500).json({ status: r.status }); }
  const rows = await r.json();

  const m = MSG[Math.floor(now.getTime() / 864e5) % MSG.length];
  let sent = 0, removed = 0, failed = 0;
  for (const row of rows) {
    if (row.last_sent === today) continue;
    try {
      const p = await fetch(row.sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400',
          Urgency: 'normal',
          Authorization: vapidAuth(row.sub.endpoint)
        },
        body: encrypt(row.sub, JSON.stringify(row.next_date === tomorrow
          ? { title: 'Lunéa 🌙', body: 'Tes règles sont prévues demain. Pense à tes protections 💗', url: '/' }
          : { title: m[0], body: m[1], url: m[2] }))
      });
      const q = 'user_id=eq.' + row.user_id;
      if (p.status === 404 || p.status === 410) {
        await fetch(E.SUPABASE_URL + '/rest/v1/push_subs?' + q, { method: 'DELETE', headers: H });
        removed++;
      } else if (p.ok) {
        await fetch(E.SUPABASE_URL + '/rest/v1/push_subs?' + q, { method: 'PATCH', headers: H, body: JSON.stringify({ last_sent: today }) });
        sent++;
      } else failed++;
    } catch (e) { failed++; }
  }
  res.status(200).json({ date: tomorrow, sent, removed, failed });
}

async function protections(res, E) {
  const H = { apikey: E.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + E.SUPABASE_SERVICE_KEY };
  const base = E.SUPABASE_URL + '/rest/v1/';
  const r = await fetch(base + 'prot_rappels?due=lte.' + new Date().toISOString() + '&select=*', { headers: H });
  if (!r.ok) return res.status(500).json({ error: 'Lecture impossible', status: r.status });
  let sent = 0, failed = 0;
  for (const row of await r.json()) {
    const q = 'user_id=eq.' + row.user_id;
    try {
      const s = await (await fetch(base + 'push_subs?' + q + '&select=sub', { headers: H })).json();
      if (!s.length) continue;
      const sub = s[0].sub;
      const p = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
          TTL: '3600', Urgency: 'high', Authorization: vapidAuth(sub.endpoint)
        },
        body: encrypt(sub, JSON.stringify({ title: 'Lunéa 🌙', body: 'Petit rappel : c’est l’heure 💗', url: '/', tag: 'lunea-protection' }))
      });
      const next = new Date(Date.now() + (row.heures || 0) * 36e5);
      const heure = (d) => Number(d.toLocaleString('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' }));
      if (row.nuit && (heure(next) >= 23 || heure(next) < 7)) {
        next.setUTCMinutes(0, 0, 0);
        while (heure(next) !== 7) next.setTime(next.getTime() + 36e5);
      }
      if (p.ok && row.heures && row.fin && next < new Date(row.fin)) {
        await fetch(base + 'prot_rappels?' + q, { method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ due: next.toISOString() }) });
        sent++;
      } else if (p.ok || p.status === 404 || p.status === 410) {
        await fetch(base + 'prot_rappels?' + q, { method: 'DELETE', headers: H });
        if (p.ok) sent++;
      } else failed++;
    } catch (e) { failed++; }
  }
  res.status(200).json({ sent, failed });
}

async function mots(res, E) {
  const H = { apikey: E.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + E.SUPABASE_SERVICE_KEY };
  const base = E.SUPABASE_URL + '/rest/v1/';
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
  const matin = Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' })) < 14;
  const veille = (k) => new Date(Date.parse(k) - 864e5).toISOString().slice(0, 10);
  const MATIN = ['Coucou 🌙 Vas-y doucement aujourd’hui, je suis là.', 'Bonjour 💗 Pense à boire et à prendre quelque chose à manger.', 'Un peu de chaleur sur le ventre peut faire du bien 🫶', 'Nouvelle journée 🌸 Tu as le droit de ralentir.'];
  const SOIR = ['Comment s’est passée ta journée ? Tu peux la noter ici 🌙', 'Bravo pour aujourd’hui ✨ Repose-toi bien.', 'Petite pensée du soir 💜 Si la douleur est forte, parles-en à quelqu’un.', 'Douce soirée 🌙 Prends un moment pour toi.'];
  const r = await fetch(base + 'push_subs?select=user_id,sub', { headers: H });
  if (!r.ok) return res.status(500).json({ error: 'Lecture impossible', status: r.status });
  let sent = 0, failed = 0;
  for (const row of await r.json()) {
    try {
      const d = await (await fetch(base + 'lunea_data?user_id=eq.' + row.user_id + '&select=data', { headers: H })).json();
      const S = d[0] && d[0].data;
      if (!S || S.mots === false) continue;
      const jours = new Set(S.logged || []);
      let debut = [...jours].filter((k) => k <= today).sort().pop();
      if (!debut) continue;
      while (jours.has(veille(debut))) debut = veille(debut);
      const n = Math.round((Date.parse(today) - Date.parse(debut)) / 864e5) + 1;
      if (n > (S.p || 5) || S.end === debut) continue;
      const liste = matin ? MATIN : SOIR;
      const p = await fetch(row.sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
          TTL: '10800', Urgency: 'normal', Authorization: vapidAuth(row.sub.endpoint)
        },
        body: encrypt(row.sub, JSON.stringify({ title: 'Lunéa', body: liste[(n - 1) % liste.length], url: '/', tag: 'lunea-mot' }))
      });
      if (p.ok) sent++; else failed++;
    } catch (e) { failed++; }
  }
  res.status(200).json({ sent, failed });
}
