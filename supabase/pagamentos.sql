-- Pedidos pagos via Pix (Mercado Pago).
-- Com "Somente pedidos pagos" ligado no painel, o cardápio não grava o pedido direto:
-- a função pedido-pix cria um Pix no Mercado Pago e guarda o pedido em magioni_payments.
-- Quando o Mercado Pago confirma o pagamento, o pedido entra na fila (magioni_requests).

-- Configurações
alter table public.magioni_settings add column if not exists paid_only boolean not null default false;
alter table public.magioni_settings add column if not exists request_price numeric(10,2) not null default 5;
alter table public.magioni_settings drop constraint if exists magioni_settings_request_price_check;
alter table public.magioni_settings add constraint magioni_settings_request_price_check
  check (request_price between 1 and 1000);

-- Valor pago no pedido (nulo = pedido gratuito)
alter table public.magioni_requests add column if not exists paid_amount numeric(10,2);

-- Pix gerados e ainda não pagos (ou já pagos, para histórico)
create table if not exists public.magioni_payments (
  id uuid primary key default gen_random_uuid(),
  mp_payment_id text unique,
  song_id uuid references public.magioni_songs(id) on delete set null,
  song_label text not null check (char_length(song_label) between 1 and 300),
  requester_name text check (requester_name is null or char_length(requester_name) <= 80),
  note text check (note is null or char_length(note) <= 500),
  req_lat double precision,
  req_lng double precision,
  amount numeric(10,2) not null check (amount > 0),
  status text not null default 'aguardando' check (status in ('aguardando','pago','expirado','cancelado')),
  qr_code text,
  request_id uuid references public.magioni_requests(id) on delete set null,
  expires_at timestamptz not null,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists magioni_payments_created_idx on public.magioni_payments (created_at desc);

alter table public.magioni_payments enable row level security;
-- Só o admin lê; quem grava é a função pedido-pix (chave de serviço, que ignora RLS)
drop policy if exists "magioni payments admin read" on public.magioni_payments;
create policy "magioni payments admin read" on public.magioni_payments for select to authenticated
  using ((select public.magioni_is_admin()));
revoke all on public.magioni_payments from anon;
grant select on public.magioni_payments to authenticated;

-- Com "Somente pedidos pagos" ligado, o público não consegue gravar pedido direto pela API.
-- Política restritiva: soma-se (E) às políticas de inserção que já existem, sem mexer nelas.
drop policy if exists "magioni requests only paid" on public.magioni_requests;
create policy "magioni requests only paid" on public.magioni_requests as restrictive for insert to anon, authenticated
  with check (
    not coalesce((select s.paid_only from public.magioni_settings s where s.id = 1), false)
    or (select public.magioni_is_admin())
  );

-- Confirma o pagamento e coloca o pedido na fila. Pode ser chamada mais de uma vez
-- (webhook e consulta do cliente ao mesmo tempo): só cria o pedido uma vez.
create or replace function public.magioni_confirm_payment(p_id uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  p public.magioni_payments;
  rid uuid;
begin
  select * into p from public.magioni_payments where id = p_id for update;
  if not found then return null; end if;
  if p.request_id is not null then return p.request_id; end if;

  insert into public.magioni_requests (song_id, song_label, requester_name, note, req_lat, req_lng, paid_amount, created_at)
  values (p.song_id, p.song_label, p.requester_name, p.note, p.req_lat, p.req_lng, p.amount, now())
  returning id into rid;

  update public.magioni_payments set status = 'pago', paid_at = now(), request_id = rid where id = p_id;
  return rid;
end $$;
revoke all on function public.magioni_confirm_payment(uuid) from public, anon, authenticated;
grant execute on function public.magioni_confirm_payment(uuid) to service_role;
