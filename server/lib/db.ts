import postgres from "postgres";
import { getConnectionById } from "./config";

export interface ConnectionDetails {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string | undefined;
  sslMode: string;
  lockTimeout?: string;
  statementTimeout?: string;
}

// Map a configured connection to the details needed to open a client.
// Returns null when the connection ID is unknown; callers raise their own error.
export function buildConnectionDetails(connectionId: string): ConnectionDetails | null {
  const conn = getConnectionById(connectionId);
  if (!conn) return null;
  return {
    host: conn.host,
    port: conn.port,
    database: conn.database,
    username: conn.username,
    password: conn.password,
    sslMode: conn.ssl_mode || "prefer",
    lockTimeout: conn.lock_timeout,
    statementTimeout: conn.statement_timeout,
  };
}

export function formatAppName(appUser?: string): string {
  if (!appUser) return "pgconsole";
  // PostgreSQL application_name has a 63 character limit
  const maxUserLen = 63 - "pgconsole/".length;
  const truncated = appUser.length > maxUserLen ? appUser.slice(0, maxUserLen) : appUser;
  return `pgconsole/${truncated}`;
}

// postgres.js turns numbers, booleans, JSON, dates and bytea into JavaScript values: the types
// it parses by default. A client made with `text: true` leaves them as PostgreSQL's text, as psql
// shows it. Parsing a large result costs more than reading it; a Date moves a timestamp without
// time zone into this process's zone and fails on infinity; JSON.parse rounds big numbers.
// fetch_types: false leaves arrays as text too, and saves a catalog query per connection.
const TEXT_TYPES: Record<string, postgres.PostgresType> = {
  text: {
    to: 25,
    from: [16, 17, 21, 23, 26, 114, 700, 701, 1082, 1114, 1184, 3802],
    serialize: (x: unknown) => String(x),
    parse: (x: string) => x,
  },
};

// A session (the SQL file runner's: its SETs and transactions span statements) must stay one
// connection: postgres.js otherwise replaces a connection after 30 to 60 minutes.
export function createClient(details: ConnectionDetails, appUser?: string, options: { text?: boolean; session?: boolean } = {}) {
  return postgres({
    ...(options.text && { types: TEXT_TYPES, fetch_types: false }),
    ...(options.session && { max_lifetime: null }),
    host: details.host,
    port: details.port,
    database: details.database,
    username: details.username,
    password: details.password,
    ssl: details.sslMode === "disable" ? false : details.sslMode,
    connect_timeout: 10,
    max: 1,
    onnotice: () => {},
    connection: {
      application_name: formatAppName(appUser),
      ...(details.lockTimeout && { lock_timeout: details.lockTimeout }),
      ...(details.statementTimeout && { statement_timeout: details.statementTimeout }),
    },
  });
}

export async function withConnection<T>(
  details: ConnectionDetails,
  fn: (sql: ReturnType<typeof postgres>) => Promise<T>,
  appUser?: string
): Promise<T> {
  const client = createClient(details, appUser);

  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
