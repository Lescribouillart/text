-- Corrige les comptes dont la photo de profil est stockée dans les métadonnées (user_metadata).
--
-- Supabase recopie user_metadata dans le jeton de connexion (JWT) envoyé avec CHAQUE requête.
-- Une photo en base64 le rend démesuré : le serveur le rejette (erreur 520 sans CORS), ce qui
-- apparaît dans le navigateur comme « Failed to fetch » pour toute lecture, écriture ou déconnexion.
--
-- L'application enregistre désormais la photo dans la table user_media (type 'avatar').
-- Ce script : 1) copie la photo existante dans user_media, 2) la retire des métadonnées.
-- À exécuter une seule fois dans Supabase > SQL Editor, puis recharger l'application.

do $$
begin
  insert into public.user_media (id, user_id, type, title, source, payload, "sortOrder", "createdAt", "updatedAt")
  select
    'profile-avatar',
    u.id,
    'avatar',
    'Photo de profil',
    'profile',
    jsonb_build_object('avatar', u.raw_user_meta_data ->> 'avatar'),
    -1,
    now(),
    now()
  from auth.users u
  where (u.raw_user_meta_data ->> 'avatar') is not null
  on conflict (user_id, id) do nothing;
exception when others then
  raise notice 'Copie de la photo ignorée (elle pourra être rechoisie dans l''application) : %', sqlerrm;
end $$;

update auth.users
set raw_user_meta_data = raw_user_meta_data - 'avatar'
where (raw_user_meta_data ->> 'avatar') is not null;
