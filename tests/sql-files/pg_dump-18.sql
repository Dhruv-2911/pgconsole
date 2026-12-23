--
-- PostgreSQL database dump
--

\restrict XNV5lXvxMlp09aMaBP8EvEJO4jfnuBsmez7M5jE3VC5UrBBoefYdSS9BO9FYoSP

-- Dumped from database version 18.7 (Ubuntu 18.7-1.pgdg24.04+5)
-- Dumped by pg_dump version 18.7 (Ubuntu 18.7-1.pgdg24.04+5)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: app; Type: SCHEMA; Schema: -; Owner: app
--

CREATE SCHEMA app;


ALTER SCHEMA app OWNER TO app;

--
-- Name: SCHEMA app; Type: COMMENT; Schema: -; Owner: app
--

COMMENT ON SCHEMA app IS 'The app''s schema; with a quote';


--
-- Name: mood; Type: TYPE; Schema: app; Owner: app
--

CREATE TYPE app.mood AS ENUM (
    'sad',
    'ok',
    'happy',
    'it''s complicated'
);


ALTER TYPE app.mood OWNER TO app;

--
-- Name: positive; Type: DOMAIN; Schema: app; Owner: app
--

CREATE DOMAIN app.positive AS integer
	CONSTRAINT positive_check CHECK ((VALUE > 0));


ALTER DOMAIN app.positive OWNER TO app;

--
-- Name: add_order(integer, integer, numeric); Type: PROCEDURE; Schema: app; Owner: app
--

CREATE PROCEDURE app.add_order(IN p integer, IN q integer, IN pr numeric)
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO app.orders (person_id, quantity, price, note) VALUES (p, q, pr, 'by procedure');
END
$$;


ALTER PROCEDURE app.add_order(IN p integer, IN q integer, IN pr numeric) OWNER TO app;

--
-- Name: mood_score(app.mood); Type: FUNCTION; Schema: app; Owner: app
--

CREATE FUNCTION app.mood_score(m app.mood) RETURNS integer
    LANGUAGE sql IMMUTABLE
    BEGIN ATOMIC
 SELECT
         CASE m
             WHEN 'sad'::app.mood THEN '-1'::integer
             WHEN 'happy'::app.mood THEN 1
             ELSE 0
         END AS "case";
END;


ALTER FUNCTION app.mood_score(m app.mood) OWNER TO app;

--
-- Name: touch(); Type: FUNCTION; Schema: app; Owner: app
--

CREATE FUNCTION app.touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
BEGIN
  -- a comment with a ; and a quote '
  INSERT INTO public.audit_log (entry) VALUES (format($q$%s order %s; done$q$, TG_OP, NEW.id));
  RETURN NEW;
END;
$_$;


ALTER FUNCTION app.touch() OWNER TO app;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: Odd "names"; here; Type: TABLE; Schema: app; Owner: app
--

CREATE TABLE app."Odd ""names""; here" (
    "a b" text,
    "c;d" integer
);


ALTER TABLE app."Odd ""names""; here" OWNER TO app;

--
-- Name: counter; Type: SEQUENCE; Schema: app; Owner: app
--

CREATE SEQUENCE app.counter
    START WITH 100
    INCREMENT BY 5
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE app.counter OWNER TO app;

--
-- Name: lines; Type: TABLE; Schema: app; Owner: app
--

CREATE TABLE app.lines (
    line text
);


ALTER TABLE app.lines OWNER TO app;

--
-- Name: people; Type: TABLE; Schema: app; Owner: app
--

CREATE TABLE app.people (
    id integer NOT NULL,
    name text NOT NULL,
    manager_id integer,
    mood app.mood,
    moods app.mood[],
    tags text[],
    profile jsonb,
    photo bytea,
    score app.positive
);


ALTER TABLE app.people OWNER TO app;

--
-- Name: TABLE people; Type: COMMENT; Schema: app; Owner: app
--

COMMENT ON TABLE app.people IS 'People;
with a newline and a \ backslash';


--
-- Name: COLUMN people.manager_id; Type: COMMENT; Schema: app; Owner: app
--

COMMENT ON COLUMN app.people.manager_id IS 'Refers to the same table';


--
-- Name: mood_counts; Type: MATERIALIZED VIEW; Schema: app; Owner: app
--

CREATE MATERIALIZED VIEW app.mood_counts AS
 SELECT mood,
    count(*) AS n
   FROM app.people
  GROUP BY mood
  WITH NO DATA;


ALTER MATERIALIZED VIEW app.mood_counts OWNER TO app;

--
-- Name: notes; Type: TABLE; Schema: app; Owner: app
--

CREATE TABLE app.notes (
    id integer NOT NULL,
    body text,
    extra text
);


ALTER TABLE app.notes OWNER TO app;

--
-- Name: orders; Type: TABLE; Schema: app; Owner: app
--

CREATE TABLE app.orders (
    id integer NOT NULL,
    person_id integer NOT NULL,
    quantity integer NOT NULL,
    price numeric(10,2) NOT NULL,
    total numeric(12,2) GENERATED ALWAYS AS (((quantity)::numeric * price)) STORED,
    note text,
    placed date DEFAULT '2026-01-01'::date NOT NULL,
    CONSTRAINT orders_quantity_check CHECK ((quantity > 0))
);


ALTER TABLE app.orders OWNER TO app;

--
-- Name: order_totals; Type: VIEW; Schema: app; Owner: app
--

CREATE VIEW app.order_totals AS
 SELECT p.name,
    app.mood_score(p.mood) AS mood_score,
    sum(o.total) AS spent
   FROM (app.people p
     JOIN app.orders o ON ((o.person_id = p.id)))
  GROUP BY p.name, p.mood;


ALTER VIEW app.order_totals OWNER TO app;

--
-- Name: orders_id_seq; Type: SEQUENCE; Schema: app; Owner: app
--

ALTER TABLE app.orders ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME app.orders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: people_id_seq; Type: SEQUENCE; Schema: app; Owner: app
--

CREATE SEQUENCE app.people_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE app.people_id_seq OWNER TO app;

--
-- Name: people_id_seq; Type: SEQUENCE OWNED BY; Schema: app; Owner: app
--

ALTER SEQUENCE app.people_id_seq OWNED BY app.people.id;


--
-- Name: audit_log; Type: TABLE; Schema: public; Owner: app
--

CREATE TABLE public.audit_log (
    id integer NOT NULL,
    entry text NOT NULL
);


ALTER TABLE public.audit_log OWNER TO app;

--
-- Name: audit_log_id_seq; Type: SEQUENCE; Schema: public; Owner: app
--

CREATE SEQUENCE public.audit_log_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.audit_log_id_seq OWNER TO app;

--
-- Name: audit_log_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: app
--

ALTER SEQUENCE public.audit_log_id_seq OWNED BY public.audit_log.id;


--
-- Name: events; Type: TABLE; Schema: public; Owner: app
--

CREATE TABLE public.events (
    id bigint NOT NULL,
    happened date NOT NULL,
    what text
)
PARTITION BY RANGE (happened);


ALTER TABLE public.events OWNER TO app;

--
-- Name: events_2025; Type: TABLE; Schema: public; Owner: app
--

CREATE TABLE public.events_2025 (
    id bigint CONSTRAINT events_id_not_null NOT NULL,
    happened date CONSTRAINT events_happened_not_null NOT NULL,
    what text
);


ALTER TABLE public.events_2025 OWNER TO app;

--
-- Name: events_2026; Type: TABLE; Schema: public; Owner: app
--

CREATE TABLE public.events_2026 (
    id bigint CONSTRAINT events_id_not_null NOT NULL,
    happened date CONSTRAINT events_happened_not_null NOT NULL,
    what text
);


ALTER TABLE public.events_2026 OWNER TO app;

--
-- Name: recent_events; Type: VIEW; Schema: public; Owner: app
--

CREATE VIEW public.recent_events AS
 SELECT id,
    happened,
    what
   FROM public.events;


ALTER VIEW public.recent_events OWNER TO app;

--
-- Name: events_2025; Type: TABLE ATTACH; Schema: public; Owner: app
--

ALTER TABLE ONLY public.events ATTACH PARTITION public.events_2025 FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');


--
-- Name: events_2026; Type: TABLE ATTACH; Schema: public; Owner: app
--

ALTER TABLE ONLY public.events ATTACH PARTITION public.events_2026 FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');


--
-- Name: people id; Type: DEFAULT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.people ALTER COLUMN id SET DEFAULT nextval('app.people_id_seq'::regclass);


--
-- Name: audit_log id; Type: DEFAULT; Schema: public; Owner: app
--

ALTER TABLE ONLY public.audit_log ALTER COLUMN id SET DEFAULT nextval('public.audit_log_id_seq'::regclass);


--
-- Data for Name: Odd "names"; here; Type: TABLE DATA; Schema: app; Owner: app
--

COPY app."Odd ""names""; here" ("a b", "c;d") FROM stdin;
x y	1
\N	\N
\.


--
-- Data for Name: lines; Type: TABLE DATA; Schema: app; Owner: app
--

COPY app.lines (line) FROM stdin;
\\.

\N
\\N
\.


--
-- Data for Name: notes; Type: TABLE DATA; Schema: app; Owner: app
--

COPY app.notes (id, body, extra) FROM stdin;
1	tab\there	plain
2	line one\nline two\r\nline three	\N
3	back\\slash \\N and \\.	
4	héllo wörld ✓ 😀 日本語	\\
5		\N
6	\N	semi; colon -- not a comment /* nor this */
7	\\.	dollar $ quoted; 'text'
8	ends with a backslash\\	 control
\.


--
-- Data for Name: orders; Type: TABLE DATA; Schema: app; Owner: app
--

COPY app.orders (id, person_id, quantity, price, note, placed) FROM stdin;
1	2	1	1.25	order #1	2026-01-02
2	3	2	2.50	order #2	2026-01-03
3	4	3	3.75	order #3	2026-01-04
4	5	4	5.00	order #4	2026-01-05
5	6	5	6.25	\N	2026-01-06
6	1	6	7.50	order #6	2026-01-07
7	2	7	8.75	order #7	2026-01-08
8	3	8	10.00	order #8	2026-01-09
9	4	9	11.25	order #9	2026-01-10
10	5	10	12.50	\N	2026-01-11
11	6	11	13.75	order #11	2026-01-12
12	1	12	15.00	order #12	2026-01-13
13	2	13	16.25	order #13	2026-01-14
14	3	14	17.50	order #14	2026-01-15
15	4	15	18.75	\N	2026-01-16
16	5	16	20.00	order #16	2026-01-17
17	6	17	21.25	order #17	2026-01-18
18	1	18	22.50	order #18	2026-01-19
19	2	19	23.75	order #19	2026-01-20
20	3	20	25.00	\N	2026-01-21
21	4	21	26.25	order #21	2026-01-22
22	5	22	27.50	order #22	2026-01-23
23	6	23	28.75	order #23	2026-01-24
24	1	24	30.00	order #24	2026-01-25
25	2	25	31.25	\N	2026-01-26
26	3	26	32.50	order #26	2026-01-27
27	4	27	33.75	order #27	2026-01-28
28	5	28	35.00	order #28	2026-01-29
29	6	29	36.25	order #29	2026-01-30
30	1	30	37.50	\N	2026-01-31
31	2	31	38.75	order #31	2026-02-01
32	3	32	40.00	order #32	2026-02-02
33	4	33	41.25	order #33	2026-02-03
34	5	34	42.50	order #34	2026-02-04
35	6	35	43.75	\N	2026-02-05
36	1	36	45.00	order #36	2026-02-06
37	2	37	46.25	order #37	2026-02-07
38	3	38	47.50	order #38	2026-02-08
39	4	39	48.75	order #39	2026-02-09
40	5	40	50.00	\N	2026-02-10
41	3	2	3.50	by procedure	2026-01-01
\.


--
-- Data for Name: people; Type: TABLE DATA; Schema: app; Owner: app
--

COPY app.people (id, name, manager_id, mood, moods, tags, profile, photo, score) FROM stdin;
1	Ada	\N	happy	{happy,ok}	{lead,"tab\tinside"}	{"langs": ["sql", "c"], "quote": "a \\"b\\""}	\\x00ff10	5
2	Bjørn	1	it's complicated	\N	{"comma, here","quote \\"x\\"",NULL}	{"nested": {"deep": [1, 2.5, null, true]}}	\\x	3
3	Chen 陈	1	ok	{}	{}	null	\N	\N
4	Dee	2	sad	{sad}	{"back\\\\slash"}	[]	\\x5c4e0a	1
5	Émile	2	\N	\N	\N	\N	\\x0d0a09	2
6	Zoë 😀	4	happy	{happy}	{""}	{"emoji": "😀", "empty": ""}	\\xdeadbeef	9
\.


--
-- Data for Name: audit_log; Type: TABLE DATA; Schema: public; Owner: app
--

COPY public.audit_log (id, entry) FROM stdin;
1	INSERT order 1; done
2	INSERT order 2; done
3	INSERT order 3; done
4	INSERT order 4; done
5	INSERT order 5; done
6	INSERT order 6; done
7	INSERT order 7; done
8	INSERT order 8; done
9	INSERT order 9; done
10	INSERT order 10; done
11	INSERT order 11; done
12	INSERT order 12; done
13	INSERT order 13; done
14	INSERT order 14; done
15	INSERT order 15; done
16	INSERT order 16; done
17	INSERT order 17; done
18	INSERT order 18; done
19	INSERT order 19; done
20	INSERT order 20; done
21	INSERT order 21; done
22	INSERT order 22; done
23	INSERT order 23; done
24	INSERT order 24; done
25	INSERT order 25; done
26	INSERT order 26; done
27	INSERT order 27; done
28	INSERT order 28; done
29	INSERT order 29; done
30	INSERT order 30; done
31	INSERT order 31; done
32	INSERT order 32; done
33	INSERT order 33; done
34	INSERT order 34; done
35	INSERT order 35; done
36	INSERT order 36; done
37	INSERT order 37; done
38	INSERT order 38; done
39	INSERT order 39; done
40	INSERT order 40; done
41	INSERT order 41; done
42	event 1
43	event 2
44	event 3
45	event 4
46	event 5
47	event 6
48	event 7
49	event 8
50	event 9
51	event 10
52	event 11
53	event 12
\.


--
-- Data for Name: events_2025; Type: TABLE DATA; Schema: public; Owner: app
--

COPY public.events_2025 (id, happened, what) FROM stdin;
1	2025-07-01	event 1
2	2025-07-31	event 2
3	2025-08-30	event 3
4	2025-09-29	event 4
5	2025-10-29	event 5
6	2025-11-28	event 6
7	2025-12-28	event 7
\.


--
-- Data for Name: events_2026; Type: TABLE DATA; Schema: public; Owner: app
--

COPY public.events_2026 (id, happened, what) FROM stdin;
8	2026-01-27	event 8
9	2026-02-26	event 9
10	2026-03-28	event 10
11	2026-04-27	event 11
12	2026-05-27	event 12
\.


--
-- Name: counter; Type: SEQUENCE SET; Schema: app; Owner: app
--

SELECT pg_catalog.setval('app.counter', 105, true);


--
-- Name: orders_id_seq; Type: SEQUENCE SET; Schema: app; Owner: app
--

SELECT pg_catalog.setval('app.orders_id_seq', 41, true);


--
-- Name: people_id_seq; Type: SEQUENCE SET; Schema: app; Owner: app
--

SELECT pg_catalog.setval('app.people_id_seq', 6, true);


--
-- Name: audit_log_id_seq; Type: SEQUENCE SET; Schema: public; Owner: app
--

SELECT pg_catalog.setval('public.audit_log_id_seq', 53, true);


--
-- Name: notes notes_pkey; Type: CONSTRAINT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.notes
    ADD CONSTRAINT notes_pkey PRIMARY KEY (id);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: people people_name_key; Type: CONSTRAINT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.people
    ADD CONSTRAINT people_name_key UNIQUE (name);


--
-- Name: people people_pkey; Type: CONSTRAINT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.people
    ADD CONSTRAINT people_pkey PRIMARY KEY (id);


--
-- Name: audit_log audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: app
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);


--
-- Name: orders_big; Type: INDEX; Schema: app; Owner: app
--

CREATE INDEX orders_big ON app.orders USING btree (person_id) WHERE (quantity > 10);


--
-- Name: recent_events recent_events_insert; Type: RULE; Schema: public; Owner: app
--

CREATE RULE recent_events_insert AS
    ON INSERT TO public.recent_events DO INSTEAD ( INSERT INTO public.events (id, happened, what)
  VALUES (new.id, new.happened, new.what);
 INSERT INTO public.audit_log (entry)
  VALUES (('event '::text || new.id));
);


--
-- Name: orders orders_touch; Type: TRIGGER; Schema: app; Owner: app
--

CREATE TRIGGER orders_touch AFTER INSERT ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch();


--
-- Name: orders orders_person_id_fkey; Type: FK CONSTRAINT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.orders
    ADD CONSTRAINT orders_person_id_fkey FOREIGN KEY (person_id) REFERENCES app.people(id) ON DELETE CASCADE;


--
-- Name: people people_manager_id_fkey; Type: FK CONSTRAINT; Schema: app; Owner: app
--

ALTER TABLE ONLY app.people
    ADD CONSTRAINT people_manager_id_fkey FOREIGN KEY (manager_id) REFERENCES app.people(id);


--
-- Name: mood_counts; Type: MATERIALIZED VIEW DATA; Schema: app; Owner: app
--

REFRESH MATERIALIZED VIEW app.mood_counts;


--
-- PostgreSQL database dump complete
--

\unrestrict XNV5lXvxMlp09aMaBP8EvEJO4jfnuBsmez7M5jE3VC5UrBBoefYdSS9BO9FYoSP

