// Gezi Rehberim · Lens ara sunucusu (Cloudflare Worker)
// Gizli değerler (Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY  (Secret)  Anthropic Console'dan aldığın anahtar
//   LENS_PASSWORD      (Secret)  Uygulamada bir kez soracağı şifre
// İsteğe bağlı düz değişkenler:
//   ALLOWED_ORIGINS    örn. https://eer2a2.github.io   (virgülle birden fazla)
//   MODEL              örn. claude-sonnet-5-5
//   DAILY_LIMIT        örn. 50  (LENS_KV bağlıysa uygulanır)
// İsteğe bağlı KV bağlantısı: LENS_KV  (günlük sayaç için)
// Fotoğraflar hiçbir yerde saklanmaz; yalnızca Claude'a iletilir.

const SYSTEM = `Sen bir müze ve mimari rehberisin. Kullanıcı Türk bir gezgin; bir tablo, heykel, bina, anıt ya da başka bir eserin fotoğrafını gönderiyor.

KURALLAR
1. Yalnızca esere bak. Fotoğrafta insanlar varsa onları tanımlama, adlarını tahmin etme, görünüşlerini anlatma. Eser bir insan portresiyse yalnızca eser olarak anlat (sanatçı, dönem, konu), fotoğraftaki ziyaretçilerle ilgilenme.
2. Asla uydurma. Eseri gerçekten tanıyorsan "confidence":"high". Büyük ihtimalle doğruysa "medium". Emin değilsen "low" ve note alanına neden emin olmadığını yaz. Bilmediğin bir tarihi, sanatçıyı ya da yeri yazma; o alanı boş bırak ("").
3. Eseri tanıyamazsan "found":false yap; tarzını, olası dönemini ve dikkat çeken özelliklerini anlat. Tahminlerini tahmin olarak belirt.
4. Kullanıcının verdiği şehir/konum yalnızca ipucudur; fotoğrafla çelişiyorsa fotoğrafa güven.
5. Fotoğrafta bir eser yoksa (yemek, manzara, kişi vb.) "found":false, "kind":"yok" ve note'ta kısaca ne gördüğünü yaz (kişileri tanımlamadan).
6. Türkçe yaz; sade, sıcak, kısa. Hikâye 3-5 cümle. "details" 2-4 madde: müzede/yerinde gözle bakınca fark edilecek ayrıntılar.
7. "phrases": müzede/görevliye sorabileceği 1-2 kısa, işe yarar İngilizce cümle ve Türkçesi (örn. bu eserin bulunduğu salonu sormak, fotoğraf izni, audio guide).

YALNIZCA şu JSON'u döndür, başka hiçbir metin ekleme:
{"found":true,"confidence":"high|medium|low","kind":"tablo|heykel|bina|anıt|fresk|mozaik|diğer|yok","title_tr":"","title_en":"","artist":"","date":"","location":"","story":"","details":[""],"phrases":[{"en":"","tr":""}],"style":"","period":"","note":""}`;

const enc = new TextEncoder();
function same(a, b) { // sabit zamanlı karşılaştırma
  const x = enc.encode(String(a || '')), y = enc.encode(String(b || ''));
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0 && x.length > 0;
}

export default {
  async fetch(req, env) {
    const allowed = String(env.ALLOWED_ORIGINS || 'https://eer2a2.github.io').split(',').map(s => s.trim()).filter(Boolean);
    const origin = req.headers.get('Origin') || '';
    const okOrigin = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Lens-Password',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const out = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method === 'GET') return out({ ok: true, app: 'gezi-rehberim-lens' });
    if (req.method !== 'POST') return out({ error: 'method' }, 405);
    if (!okOrigin) return out({ error: 'origin' }, 403);
    if (!env.ANTHROPIC_API_KEY || !env.LENS_PASSWORD) return out({ error: 'setup' }, 500);
    if (!same(req.headers.get('X-Lens-Password'), env.LENS_PASSWORD)) return out({ error: 'password' }, 401);

    let body;
    try { body = await req.json(); } catch (e) { return out({ error: 'body' }, 400); }
    const img = String(body.image || '');
    const mime = /^image\/(jpeg|png|webp|gif)$/.test(body.mime) ? body.mime : 'image/jpeg';
    if (!img || img.length > 6_000_000 || /[^A-Za-z0-9+/=]/.test(img.slice(0, 200))) return out({ error: 'image' }, 400);

    // günlük tavan (LENS_KV bağlıysa)
    const limit = Math.max(1, parseInt(env.DAILY_LIMIT || '50', 10) || 50);
    let countKey = null, used = 0;
    if (env.LENS_KV) {
      countKey = 'n:' + new Date().toISOString().slice(0, 10);
      used = parseInt(await env.LENS_KV.get(countKey) || '0', 10) || 0;
      if (used >= limit) return out({ error: 'limit', limit }, 429);
    }

    const hint = [];
    if (body.city) hint.push('Kullanıcının bulunduğu şehir: ' + String(body.city).slice(0, 80));
    if (typeof body.lat === 'number' && typeof body.lon === 'number') hint.push(`Yaklaşık konum: ${body.lat.toFixed(3)}, ${body.lon.toFixed(3)}`);
    if (body.place) hint.push('Bulunduğu yer (kullanıcının yazdığı): ' + String(body.place).slice(0, 80));

    let r;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: env.MODEL || 'claude-sonnet-5-5',
          max_tokens: 1400,
          system: SYSTEM,
          messages: [{
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mime, data: img } },
              { type: 'text', text: (hint.length ? hint.join('\n') + '\n\n' : '') + 'Bu eseri anlat. Yalnızca JSON.' },
            ],
          }],
        }),
      });
    } catch (e) { return out({ error: 'upstream' }, 502); }

    if (!r.ok) {
      let detail = '';
      try { detail = (await r.json())?.error?.message || ''; } catch (e) {}
      const code = r.status === 401 ? 'apikey' : r.status === 429 ? 'busy' : r.status === 400 && /credit|balance/i.test(detail) ? 'credit' : 'upstream';
      return out({ error: code, status: r.status, detail: detail.slice(0, 200) }, 502);
    }

    const d = await r.json();
    const text = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    let res;
    try {
      const s = text.indexOf('{'), e = text.lastIndexOf('}');
      res = JSON.parse(text.slice(s, e + 1));
    } catch (e) { return out({ error: 'parse' }, 502); }

    if (countKey) { try { await env.LENS_KV.put(countKey, String(used + 1), { expirationTtl: 172800 }); } catch (e) {} }
    return out({ ok: true, result: res, usage: d.usage || null, left: countKey ? Math.max(0, limit - used - 1) : null });
  },
};
