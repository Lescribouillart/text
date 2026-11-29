alter table public.user_cards enable row level security;
alter table public.user_media enable row level security;

grant select, insert, update, delete on public.user_cards to authenticated;
grant select, insert, update, delete on public.user_media to authenticated;

alter table public.user_cards drop constraint if exists user_cards_pkey;
alter table public.user_cards
  add constraint user_cards_pkey primary key (user_id, id);

alter table public.user_media drop constraint if exists user_media_pkey;
alter table public.user_media
  add constraint user_media_pkey primary key (user_id, id);

drop policy if exists "user_cards_owner_select" on public.user_cards;
drop policy if exists "user_cards_owner_insert" on public.user_cards;
drop policy if exists "user_cards_owner_update" on public.user_cards;
drop policy if exists "user_cards_owner_delete" on public.user_cards;

create policy "user_cards_owner_select"
on public.user_cards for select
to authenticated
using (auth.uid() = user_id);

create policy "user_cards_owner_insert"
on public.user_cards for insert
to authenticated
with check (auth.uid() = user_id);

create policy "user_cards_owner_update"
on public.user_cards for update
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create policy "user_cards_owner_delete"
on public.user_cards for delete
to authenticated
using (auth.uid() = user_id);

drop policy if exists "user_media_owner_select" on public.user_media;
drop policy if exists "user_media_owner_insert" on public.user_media;
drop policy if exists "user_media_owner_update" on public.user_media;
drop policy if exists "user_media_owner_delete" on public.user_media;

create policy "user_media_owner_select"
on public.user_media for select
to authenticated
using (auth.uid() = user_id);

create policy "user_media_owner_insert"
on public.user_media for insert
to authenticated
with check (auth.uid() = user_id);

create policy "user_media_owner_update"
on public.user_media for update
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create policy "user_media_owner_delete"
on public.user_media for delete
to authenticated
using (auth.uid() = user_id);
