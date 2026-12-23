-- The fixture's part for real clusters (tests/migration-fixture.sql): extensions PGlite
-- doesn't have. A foreign table (file_fdw), and a column whose type comes from an
-- extension (citext) that a new target database lacks.
CREATE EXTENSION file_fdw;
CREATE SERVER fixture_files FOREIGN DATA WRAPPER file_fdw;
CREATE FOREIGN TABLE app.imported (a int, b text) SERVER fixture_files OPTIONS (filename '/dev/null', format 'csv');
CREATE EXTENSION citext SCHEMA public;
CREATE TABLE app.tags (id int PRIMARY KEY, label public.citext NOT NULL);
INSERT INTO app.tags SELECT g, 'Tag ' || g FROM generate_series(1, 20) g;
