-- Weir database roles and extensions (SEC-01).
--
-- Runs once, as the bootstrap superuser (POSTGRES_USER), against POSTGRES_DB, when the
-- postgres entrypoint initialises an empty data directory. It is idempotent so it can also
-- be re-run by hand or by test helpers:
--   psql -v ON_ERROR_STOP=1 -U postgres -d weir -f 00-roles.sql
--
-- Passwords come from the environment (psql \getenv):
--   WEIR_OWNER_PASSWORD  password for weir_owner (migrations, owns all objects)
--   WEIR_APP_PASSWORD    password for weir_app (runtime; subject to RLS)
--
-- Table-level privileges are NOT granted here: each migration grants exactly what
-- weir_app needs on the tables it creates (BUILD_PLAN §3.1).

\set ON_ERROR_STOP on

\getenv owner_password WEIR_OWNER_PASSWORD
\getenv app_password WEIR_APP_PASSWORD

\if :{?owner_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'WEIR_OWNER_PASSWORD is not set'; END $$;
\endif
\if :{?app_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'WEIR_APP_PASSWORD is not set'; END $$;
\endif

-- Rename from Conduit (D-204) -------------------------------------------------------------
-- Databases created before the rebrand have conduit_owner, conduit_app and conduit_monitor.
-- Renaming keeps each role's OID, so ownership, grants and RLS policies follow unchanged; only a
-- superuser can do it, which is why it lives here rather than in a migration. Password hashes
-- (SCRAM) survive a rename; the ALTER ROLE statements below set them again anyway. Run this
-- file once by hand on such a database, then `pnpm db:migrate` (migration 0036) as weir_owner.

SELECT format('ALTER ROLE %I RENAME TO %I', old_name, new_name)
FROM (VALUES ('conduit_owner', 'weir_owner'), ('conduit_app', 'weir_app'),
             ('conduit_monitor', 'weir_monitor')) AS renames(old_name, new_name)
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = old_name)
  AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = new_name)
\gexec

-- Roles -----------------------------------------------------------------------------------

SELECT 'CREATE ROLE weir_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'weir_owner')
\gexec

SELECT 'CREATE ROLE weir_app'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'weir_app')
\gexec

-- Migration role: owns the database, the public schema and every object migrations create.
-- Not a superuser and cannot bypass RLS; tables use FORCE ROW LEVEL SECURITY anyway.
ALTER ROLE weir_owner WITH
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT
  PASSWORD :'owner_password';

-- Runtime role used by web, api and engine. Never owns objects; never bypasses RLS.
ALTER ROLE weir_app WITH
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT
  PASSWORD :'app_password';

-- Database and schema ownership --------------------------------------------------------------

SELECT format('ALTER DATABASE %I OWNER TO weir_owner', current_database())
\gexec

-- Only the two Weir roles (and superusers) may connect.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database())
\gexec
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO weir_owner, weir_app', current_database())
\gexec

ALTER SCHEMA public OWNER TO weir_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO weir_app;

-- Extensions --------------------------------------------------------------------------------
-- vector is not a trusted extension, so it must be created by a superuser here.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- pg-boss queue schema (BUILD_PLAN T0.5) ----------------------------------------------------
-- The engine runs pg-boss as weir_app, which cannot create schemas (no CREATE on the database).
-- pg-boss creates and alters its own tables at runtime (per-queue partitions, version upgrades),
-- so the schema belongs to weir_app; apps/engine starts pg-boss with createSchema: false.
-- The pgboss schema holds no tenant data and is the documented exception to withTenant()
-- (CONVENTIONS §6). Existing dev volumes: re-run this file with psql (see the header).

CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION weir_app;

-- Monitoring role (T8.1, D-176) ------------------------------------------------------------------
-- Optional: created only when WEIR_MONITOR_PASSWORD is set. The OTel collector's Postgres
-- receiver signs in as weir_monitor to read server statistics (pg_stat_*, sizes). pg_monitor
-- reads statistics and settings only; it grants no SELECT on any table, so no tenant data.

\getenv monitor_password WEIR_MONITOR_PASSWORD
\if :{?monitor_password}
SELECT 'CREATE ROLE weir_monitor'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'weir_monitor')
\gexec
ALTER ROLE weir_monitor WITH
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT
  CONNECTION LIMIT 5
  PASSWORD :'monitor_password';
GRANT pg_monitor TO weir_monitor;
SELECT format('GRANT CONNECT ON DATABASE %I TO weir_monitor', current_database())
\gexec
\endif
