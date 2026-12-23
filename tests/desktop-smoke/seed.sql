-- Test data for the desktop smoke test (tests/desktop-smoke/smoke.mjs), loaded into a
-- fresh PostgreSQL server as a superuser: psql -v ON_ERROR_STOP=1 -f seed.sql
-- The login is a throwaway for test runs only.
CREATE ROLE pgc_user LOGIN PASSWORD 'pgc-user-pw';
CREATE DATABASE pgc_smoke OWNER pgc_user;
-- Empty: the smoke test runs its dump of pgc_smoke into it
CREATE DATABASE pgc_restore OWNER pgc_user;

\connect pgc_smoke
SET ROLE pgc_user;

CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL,
  country text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO customers (id, name, country) VALUES (1, 'Asha', 'IN'), (2, 'Ben', 'US'), (3, 'Chen', 'CN');

CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers,
  total numeric(10, 2) NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO orders (id, customer_id, total) VALUES (1, 1, 120.50), (2, 1, 30.00), (3, 2, 99.99);

-- File exports: the values an export must keep exactly. The Unicode is written as escapes,
-- so the result doesn't depend on psql's client encoding (Windows).
CREATE TABLE export_check (
  id integer PRIMARY KEY,
  label text,
  amount numeric,
  data bytea,
  doc jsonb,
  tags text[]
);
INSERT INTO export_check VALUES
  (1, 'plain', 123456789012345678901234567890, '\x00ff', '{"a": 1}', '{x,y}'),
  (2, E'say "hi", then\nleave', NULL, NULL, '[1, "two"]', '{}'),
  (3, E'=Gr\u00fc\u00dfe \U0001F44B', -0.5, '\xdeadbeef', NULL, NULL);

-- File imports: export_check's CSV export goes back into this copy with Replace, which
-- must leave exactly the file's rows (the stale one goes).
CREATE TABLE import_copy (LIKE export_check INCLUDING ALL);
INSERT INTO import_copy (id, label) VALUES (9, 'stale');
