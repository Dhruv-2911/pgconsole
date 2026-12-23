-- The database for sql-files' fixture dumps and round trip (make-dumps.sh,
-- sql-files-dumps.test.ts, sql-files-roundtrip.test.ts): every kind of object the spec's round
-- trip names, and text that stresses the statement lexer and COPY's text format.
-- Loaded by a non-superuser that owns the database; the tests count its rows per table.

CREATE SCHEMA app;
COMMENT ON SCHEMA app IS 'The app''s schema; with a quote';

CREATE TYPE app.mood AS ENUM ('sad', 'ok', 'happy', 'it''s complicated');
CREATE DOMAIN app.positive AS integer CHECK (VALUE > 0);

CREATE SEQUENCE app.counter START 100 INCREMENT 5;
SELECT nextval('app.counter'), nextval('app.counter');

CREATE TABLE app.people (
  id serial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  manager_id integer REFERENCES app.people (id),
  mood app.mood,
  moods app.mood[],
  tags text[],
  profile jsonb,
  photo bytea,
  score app.positive
);
COMMENT ON TABLE app.people IS E'People;\nwith a newline and a \\ backslash';
COMMENT ON COLUMN app.people.manager_id IS 'Refers to the same table';

CREATE TABLE app.orders (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  person_id integer NOT NULL REFERENCES app.people (id) ON DELETE CASCADE,
  quantity integer NOT NULL CHECK (quantity > 0),
  price numeric(10, 2) NOT NULL,
  total numeric(12, 2) GENERATED ALWAYS AS (quantity * price) STORED,
  note text,
  placed date NOT NULL DEFAULT '2026-01-01'
);
CREATE INDEX orders_big ON app.orders (person_id) WHERE quantity > 10;

CREATE TABLE public.events (
  id bigint NOT NULL,
  happened date NOT NULL,
  what text
) PARTITION BY RANGE (happened);
CREATE TABLE public.events_2025 PARTITION OF public.events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');

CREATE TABLE public.audit_log (id serial PRIMARY KEY, entry text NOT NULL);

CREATE TABLE app.notes (id integer PRIMARY KEY, body text, extra text);
CREATE TABLE app.lines (line text);
CREATE TABLE app."Odd ""names""; here" ("a b" text, "c;d" integer);

/* Functions: plpgsql with nested dollar quotes /* and a nested comment */, an SQL-standard
   body (BEGIN ATOMIC), a procedure, a trigger and a rule with two actions. */
CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  -- a comment with a ; and a quote '
  INSERT INTO public.audit_log (entry) VALUES (format($q$%s order %s; done$q$, TG_OP, NEW.id));
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER orders_touch AFTER INSERT ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch();

CREATE FUNCTION app.mood_score(m app.mood) RETURNS integer
LANGUAGE sql IMMUTABLE
BEGIN ATOMIC
  SELECT CASE m WHEN 'sad' THEN -1 WHEN 'happy' THEN 1 ELSE 0 END;
END;

CREATE PROCEDURE app.add_order(p integer, q integer, pr numeric) LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO app.orders (person_id, quantity, price, note) VALUES (p, q, pr, 'by procedure');
END
$$;

CREATE VIEW app.order_totals AS
  SELECT p.name, app.mood_score(p.mood) AS mood_score, sum(o.total) AS spent
  FROM app.people p JOIN app.orders o ON o.person_id = p.id
  GROUP BY p.name, p.mood;

CREATE MATERIALIZED VIEW app.mood_counts AS SELECT mood, count(*) AS n FROM app.people GROUP BY mood;

CREATE VIEW public.recent_events AS SELECT id, happened, what FROM public.events;
CREATE RULE recent_events_insert AS ON INSERT TO public.recent_events DO INSTEAD (
  INSERT INTO public.events (id, happened, what) VALUES (NEW.id, NEW.happened, NEW.what);
  INSERT INTO public.audit_log (entry) VALUES ('event ' || NEW.id)
);

-- Rows: people 6, orders 41, events_2025 7, events_2026 5, audit_log 53, notes 8, lines 4,
-- "Odd ""names""; here" 2.
INSERT INTO app.people (name, manager_id, mood, moods, tags, profile, photo, score) VALUES
  ('Ada', NULL, 'happy', '{happy,ok}', ARRAY['lead', E'tab\tinside'], '{"langs": ["sql", "c"], "quote": "a \"b\""}', '\x00ff10', 5),
  ('Bjørn', 1, 'it''s complicated', NULL, ARRAY['comma, here', 'quote "x"', NULL], '{"nested": {"deep": [1, 2.5, null, true]}}', '\x', 3),
  ('Chen 陈', 1, 'ok', '{}', '{}', 'null', NULL, NULL),
  ('Dee', 2, 'sad', '{sad}', ARRAY['back\slash'], '[]', decode('5c4e0a', 'hex'), 1),
  ('Émile', 2, NULL, NULL, NULL, NULL, '\x0d0a09', 2),
  ('Zoë 😀', 4, 'happy', '{happy}', ARRAY[''], '{"emoji": "😀", "empty": ""}', '\xdeadbeef', 9);

INSERT INTO app.orders (person_id, quantity, price, note, placed)
SELECT 1 + g % 6, g, g * 1.25, CASE WHEN g % 5 = 0 THEN NULL ELSE 'order #' || g END, date '2026-01-01' + g
FROM generate_series(1, 40) g;
CALL app.add_order(3, 2, 3.50);

INSERT INTO public.recent_events SELECT g, date '2025-06-01' + g * 30, 'event ' || g FROM generate_series(1, 12) g;

INSERT INTO app.notes VALUES
  (1, E'tab\there', 'plain'),
  (2, E'line one\nline two\r\nline three', NULL),
  (3, E'back\\slash \\N and \\.', ''),
  (4, 'héllo wörld ✓ 😀 日本語', E'\\'),
  (5, '', NULL),
  (6, NULL, 'semi; colon -- not a comment /* nor this */'),
  (7, E'\\.', $$dollar $ quoted; 'text'$$),
  (8, E'ends with a backslash\\', E'\x01\x7f control');

INSERT INTO app.lines VALUES (E'\\.'), (''), (NULL), (E'\\N');

INSERT INTO app."Odd ""names""; here" VALUES ('x y', 1), (NULL, NULL);

REFRESH MATERIALIZED VIEW app.mood_counts;
