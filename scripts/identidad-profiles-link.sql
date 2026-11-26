-- Identidad unificada: `auth_custom.profiles` como tabla de usuarios.
-- Fase link (2026-11-26): agrega el vínculo, backfillea y deja las columnas
-- locales (username/role/slack_email) como fallback. NO toca `profiles`.
--
-- Orden de deploy: correr este SQL ANTES de deployar el código de la rama
-- `feat/identidad-profiles`. Es idempotente (se puede re-ejecutar).
--
-- Datos esperados:
--   users: 9 filas; 8 matchean por email, gonza por su email corporativo.
--   people: 120 filas; 109 matchean por email; los 11 históricos quedan NULL.
--   ignacio.valerio: PM en el tracker, `matcheador` en profiles -> override.

begin;

-- ---------------------------------------------------------------------------
-- users: vínculo + override de rol
-- ---------------------------------------------------------------------------
alter table "Gestion_supervisores".users
  add column if not exists profile_id uuid;
alter table "Gestion_supervisores".users
  add column if not exists role_override text;

comment on column "Gestion_supervisores".users.profile_id is
  'Identidad canónica en auth_custom.profiles. NULL = sin backfill (legacy).';
comment on column "Gestion_supervisores".users.role_override is
  'Excepción transitoria del tracker (profiles.role manda). Solo supervisor|pm.';

-- 8/9: username = email corporativo.
update "Gestion_supervisores".users u
set profile_id = p.id
from auth_custom.profiles p
where lower(p.email) = lower(u.username)
  and u.profile_id is null;

-- gonza: username legacy "gonza", email corporativo confirmado.
update "Gestion_supervisores".users u
set profile_id = p.id
from auth_custom.profiles p
where u.username = 'gonza'
  and lower(p.email) = 'gonzalo.ramirez@grupokelsoft.com'
  and u.profile_id is null;

-- Ignacio: PM del tracker, `matcheador` en profiles hasta que la otra
-- plataforma corrija su rol.
update "Gestion_supervisores".users
set role_override = 'pm'
where lower(username) = 'ignacio.valerio@grupokelsoft.com';

-- Gonza: supervisor del tracker; override defensivo por si profiles.role no
-- es staff (su username legacy es "gonza", el email es el corporativo).
update "Gestion_supervisores".users
set role_override = 'supervisor'
where lower(username) = 'gonza' and role_override is null;

create unique index if not exists idx_users_profile_id
  on "Gestion_supervisores".users (profile_id);

do $$
begin
  alter table "Gestion_supervisores".users
    add constraint users_profile_id_fkey
    foreign key (profile_id) references auth_custom.profiles(id)
    on delete set null;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter table "Gestion_supervisores".users
    add constraint users_role_override_check
    check (role_override is null or role_override in ('supervisor', 'pm'));
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- people: vínculo (los históricos sin profile quedan NULL)
-- ---------------------------------------------------------------------------
alter table "Gestion_supervisores".people
  add column if not exists profile_id uuid;

comment on column "Gestion_supervisores".people.profile_id is
  'Identidad canónica en auth_custom.profiles. NULL = persona histórica sin cuenta.';

update "Gestion_supervisores".people pe
set profile_id = p.id
from auth_custom.profiles p
where lower(p.email) = lower(pe.google_email)
  and pe.profile_id is null;

create unique index if not exists idx_people_profile_id
  on "Gestion_supervisores".people (profile_id);

do $$
begin
  alter table "Gestion_supervisores".people
    add constraint people_profile_id_fkey
    foreign key (profile_id) references auth_custom.profiles(id)
    on delete set null;
exception when duplicate_object then null;
end $$;

commit;

-- ---------------------------------------------------------------------------
-- Verificación (correr aparte)
-- ---------------------------------------------------------------------------
-- select u.id, u.username, u.role, u.role_override, u.profile_id,
--        p.email as profile_email, p.role as profile_role
-- from "Gestion_supervisores".users u
-- left join auth_custom.profiles p on p.id = u.profile_id
-- order by u.username;
--
-- select count(*) as people, count(profile_id) as con_profile
-- from "Gestion_supervisores".people;
