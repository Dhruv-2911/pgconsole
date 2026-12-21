-- Test data for the desktop smoke test (tests/desktop-smoke/smoke.mjs), loaded into a
-- fresh PostgreSQL server as a superuser: psql -v ON_ERROR_STOP=1 -f seed.sql
-- The login is a throwaway for test runs only.
CREATE ROLE pgc_user LOGIN PASSWORD 'pgc-user-pw';
CREATE DATABASE pgc_smoke OWNER pgc_user;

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
