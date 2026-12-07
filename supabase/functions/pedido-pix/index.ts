// Pedidos pagos via Pix (Mercado Pago, API de Orders).
//
// POST { action: 'criar', song_id, name?, note?, lat?, lng? }
//   → cria o Pix no Mercado Pago e devolve QR code + "copia e cola".
// POST { action: 'status', id }
//   → diz se o Pix já foi pago (e confirma o pedido se o Mercado Pago já aprovou).
// POST ?webhook=1 (chamado pelo Mercado Pago, tópico "Order")
//   → aviso de pagamento: consulta a order na API e confirma o pedido.
//
// Segredos (Supabase → Edge Functions → Secrets):
//   MP_ACCESS_TOKEN     obrigatório: Access Token de produção do Mercado Pago
//   MP_WEBHOOK_SECRET   opcional: "assinatura secreta" dos webhooks (valida o aviso)
//   MP_PAYER_EMAIL      opcional: e-mail enviado como pagador (o Pix não usa, mas a API exige)
//
// Webhook: no painel do Mercado Pago (Suas integrações → aplicação → Webhooks), cadastre
//   https://<projeto>.supabase.co/functions/v1/pedido-pix?webhook=1  com o tópico "Order".
//
// Publicar com verificação de JWT desligada (o Mercado Pago não manda token do Supabase):
//   supabase functions deploy pedido-pix --no-verify-jwt
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const sb = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});
const MP_TOKEN = Deno.env.get('MP_ACCESS_TOKEN') ?? '';
const MP_WEBHOOK_SECRET = Deno.env.get('MP_WEBHOOK_SECRET') ?? '';
const PAYER_EMAIL = Deno.env.get('MP_PAYER_EMAIL') || 'pedidos@magionioficial.com.br';

const PIX_MINUTES = 30; // mínimo aceito pelo Mercado Pago para Pix na API de Orders
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function distanceM(lat1: number, lng1: number, lat2: number, lng2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

async function mp(path: string, init: RequestInit = {}) {
  const r = await fetch(`https://api.mercadopago.com${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${MP_TOKEN}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

/* Consulta a order no Mercado Pago e atualiza o nosso registro.
   Nunca confia no que chega pelo webhook ou pelo cliente: a fonte é sempre a API. */
async function sync(orderId: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) return null;
  const { ok, data } = await mp(`/v1/orders/${orderId}`);
  if (!ok) return null;
  const ref = String(data.external_reference ?? '');
  if (!UUID.test(ref)) return null;
  const { data: row } = await sb.from('magioni_payments').select('id, status, amount, mp_payment_id').eq('id', ref).maybeSingle();
  if (!row || (row.mp_payment_id && row.mp_payment_id !== String(data.id))) return null;

  if (data.status === 'processed' && data.status_detail === 'accredited') {
    const paid = Number(data.total_paid_amount ?? data.transactions?.payments?.[0]?.paid_amount ?? 0);
    if (paid + 0.001 < Number(row.amount)) return 'aguardando'; // valor menor que o cobrado
    await sb.rpc('magioni_confirm_payment', { p_id: row.id });
    return 'pago';
  }
  if (['failed', 'canceled', 'cancelled', 'expired', 'refunded', 'charged_back'].includes(data.status)) {
    if (row.status === 'aguardando') await sb.from('magioni_payments').update({ status: 'expirado' }).eq('id', row.id);
    return 'expirado';
  }
  return row.status;
}

// Valida a assinatura do webhook (x-signature), quando MP_WEBHOOK_SECRET está configurado
async function validSignature(req: Request, dataId: string) {
  if (!MP_WEBHOOK_SECRET) return true;
  const sig = req.headers.get('x-signature') ?? '';
  const requestId = req.headers.get('x-request-id') ?? '';
  const parts = Object.fromEntries(sig.split(',').map((p) => p.trim().split('=') as [string, string]));
  if (!parts.ts || !parts.v1) return false;
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  const manifest = `id:${id};request-id:${requestId};ts:${parts.ts};`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(MP_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(manifest));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex === parts.v1;
}

async function webhook(req: Request, url: URL) {
  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { /* sem corpo */ }
  const type = body.type ?? body.topic ?? url.searchParams.get('type') ?? url.searchParams.get('topic');
  const dataId = String(body?.data?.id ?? url.searchParams.get('data.id') ?? url.searchParams.get('id') ?? '');
  if (type !== 'order' || !dataId) return json({ ok: true });
  if (!(await validSignature(req, dataId))) return json({ error: 'assinatura inválida' }, 401);
  await sync(dataId);
  return json({ ok: true });
}

async function criar(body: Record<string, any>) {
  if (!MP_TOKEN) return json({ error: 'Pagamento indisponível no momento.' }, 503);

  const { data: st } = await sb.from('magioni_settings').select('*').eq('id', 1).maybeSingle();
  if (!st?.requests_open) return json({ error: 'Os pedidos estão fechados agora.', code: 'closed' }, 409);
  if (!st.paid_only) return json({ error: 'Pedidos pagos estão desligados.', code: 'not_paid' }, 409);

  const songId = String(body.song_id ?? '');
  if (!UUID.test(songId)) return json({ error: 'Música inválida.' }, 400);
  const lat = typeof body.lat === 'number' && Number.isFinite(body.lat) ? body.lat : null;
  const lng = typeof body.lng === 'number' && Number.isFinite(body.lng) ? body.lng : null;
  const name = String(body.name ?? '').trim().slice(0, 80) || null;
  const note = String(body.note ?? '').trim().slice(0, 500) || null;

  // Limite por distância (mesma regra do cardápio)
  if (st.geo_enabled && st.geo_lat != null && st.geo_lng != null) {
    if (lat == null || lng == null || distanceM(st.geo_lat, st.geo_lng, lat, lng) > Number(st.geo_radius_m || 300)) {
      return json({ error: 'O cardápio só funciona no local do show.', code: 'geo' }, 403);
    }
  }

  const [song, played] = await Promise.all([
    sb.from('magioni_songs').select('id, title, artist, active').eq('id', songId).maybeSingle(),
    sb.rpc('magioni_played_song_ids'),
  ]);
  if (!song.data?.active) return json({ error: 'Essa música não está disponível.' }, 409);
  const playedIds = new Set((played.data ?? []).map((r: any) => (typeof r === 'string' ? r : r.magioni_played_song_ids ?? r.song_id)));
  if (playedIds.has(songId)) return json({ error: 'Essa música já tocou neste show.', code: 'played' }, 409);

  // Freio contra abuso: muitos Pix em aberto ao mesmo tempo
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  const { count } = await sb.from('magioni_payments').select('id', { count: 'exact', head: true })
    .eq('status', 'aguardando').gte('created_at', since);
  if ((count ?? 0) > 80) return json({ error: 'Muitos pedidos ao mesmo tempo. Tente de novo em instantes.' }, 429);

  const amount = Number(st.request_price);
  const label = `${song.data.title} — ${song.data.artist}`;
  const expires = new Date(Date.now() + PIX_MINUTES * 60_000);
  const { data: row, error } = await sb.from('magioni_payments').insert({
    song_id: songId, song_label: label, requester_name: name, note,
    req_lat: lat, req_lng: lng, amount, expires_at: expires.toISOString(),
  }).select('id').single();
  if (error) return json({ error: 'Não deu pra gerar o Pix agora.' }, 500);

  const value = amount.toFixed(2);
  const pay = await mp('/v1/orders', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': row.id },
    body: JSON.stringify({
      type: 'online',
      processing_mode: 'automatic',
      external_reference: row.id,
      total_amount: value,
      description: `Pedido de música: ${label}`.slice(0, 150),
      payer: { email: PAYER_EMAIL, ...(name ? { first_name: name.slice(0, 60) } : {}) },
      transactions: {
        payments: [{
          amount: value,
          payment_method: { id: 'pix', type: 'bank_transfer' },
          expiration_time: `PT${PIX_MINUTES}M`,
        }],
      },
    }),
  });
  const tx = pay.data?.transactions?.payments?.[0]?.payment_method;
  if (!pay.ok || !tx?.qr_code) {
    console.error('Mercado Pago recusou o Pix', pay.status, JSON.stringify(pay.data));
    await sb.from('magioni_payments').update({ status: 'cancelado' }).eq('id', row.id);
    return json({ error: 'Não deu pra gerar o Pix agora. Tente de novo.' }, 502);
  }

  await sb.from('magioni_payments').update({ mp_payment_id: String(pay.data.id), qr_code: tx.qr_code }).eq('id', row.id);
  return json({
    id: row.id,
    amount,
    song: label,
    qr_code: tx.qr_code,
    qr_code_base64: tx.qr_code_base64 ?? null,
    expires_at: expires.toISOString(),
  });
}

async function status(body: Record<string, any>) {
  const id = String(body.id ?? '');
  if (!UUID.test(id)) return json({ error: 'Pagamento inválido.' }, 400);
  const { data: row } = await sb.from('magioni_payments').select('id, status, mp_payment_id, expires_at, amount, qr_code').eq('id', id).maybeSingle();
  if (!row) return json({ error: 'Pagamento não encontrado.' }, 404);
  let s = row.status;
  if (s === 'aguardando' && row.mp_payment_id && MP_TOKEN) s = (await sync(row.mp_payment_id)) ?? s;
  // Passou do prazo (com folga) e o Mercado Pago não aprovou: expira
  if (s === 'aguardando' && Date.now() > new Date(row.expires_at).getTime() + 2 * 60_000) {
    await sb.from('magioni_payments').update({ status: 'expirado' }).eq('id', id).eq('status', 'aguardando');
    s = 'expirado';
  }
  return json(s === 'aguardando' ? { status: s, amount: Number(row.amount), qr_code: row.qr_code } : { status: s });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);
  const url = new URL(req.url);
  try {
    if (url.searchParams.has('webhook')) return await webhook(req, url);
    let body: Record<string, any> = {};
    try { body = await req.json(); } catch { /* corpo vazio */ }
    if (body.action === 'criar') return await criar(body);
    if (body.action === 'status') return await status(body);
    return json({ error: 'Ação inválida' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: 'Erro inesperado.' }, 500);
  }
});
