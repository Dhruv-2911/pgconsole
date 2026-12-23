-- The fixture's part for PostgreSQL 18 and later (tests/migration-fixture.sql): a virtual
-- generated column, and a NOT NULL constraint with a name of its own.
CREATE TABLE app.readings (
  id int PRIMARY KEY,
  celsius numeric CONSTRAINT readings_celsius_required NOT NULL,
  fahrenheit numeric GENERATED ALWAYS AS (celsius * 9 / 5 + 32) VIRTUAL
);
INSERT INTO app.readings (id, celsius) SELECT g, g / 4.0 FROM generate_series(1, 100) g;
