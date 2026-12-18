import { withConnection, type ConnectionDetails } from '../db'

export interface ServerTestResult {
  version: string
  databases: string[]
}

const DISCOVERY_TIMEOUT = '10s'

// Databases this login can actually open: no templates, none that refuse connections,
// none where CONNECT was revoked from this role.
async function listConnectableDatabases(sql: Parameters<Parameters<typeof withConnection>[1]>[0]): Promise<string[]> {
  const rows = await sql`
    SELECT datname FROM pg_database
    WHERE datallowconn AND NOT datistemplate
      AND has_database_privilege(current_user, datname, 'CONNECT')
    ORDER BY datname`
  return rows.map((row) => row.datname as string)
}

// Connect to the server's maintenance database and list its databases.
export async function discoverDatabases(details: ConnectionDetails): Promise<string[]> {
  return withConnection({ ...details, statementTimeout: DISCOVERY_TIMEOUT }, listConnectableDatabases)
}

// Same as discovery, plus the server version, for the "Test" button.
export async function testServer(details: ConnectionDetails): Promise<ServerTestResult> {
  return withConnection({ ...details, statementTimeout: DISCOVERY_TIMEOUT }, async (sql) => {
    const [{ server_version }] = await sql`SHOW server_version`
    return { version: server_version as string, databases: await listConnectableDatabases(sql) }
  })
}

const CERTIFICATE_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
])

// Turn a driver or network error into a plain sentence the settings form can show.
// Never includes the password.
export function describeConnectionError(err: unknown, details: ConnectionDetails): string {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : ''
  const message = err instanceof Error ? err.message : String(err)
  const where = `${details.host}:${details.port}`
  // The usual blockers when Postgres runs on another machine, e.g. a laptop on the local network
  const networkHint = `Check that Postgres on ${details.host} listens on this address (listen_addresses in postgresql.conf), that pg_hba.conf allows this computer, and that a firewall allows port ${details.port}.`

  let text: string
  if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    text = `Can't reach ${where}. ${networkHint}`
  } else if (code === 'CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    text = `Timed out connecting to ${where}. ${networkHint}`
  } else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    text = `Host not found: ${details.host}. Check the host name or IP address.`
  } else if (code === '28P01') {
    text = `Authentication failed for user "${details.username}". Check the username and password.`
  } else if (code === '28000') {
    text = `The server refused this login: ${message}`
  } else if (code === '3D000') {
    text = `Database "${details.database}" does not exist on this server. Check the maintenance database.`
  } else if (code === '57014') {
    text = 'The server took too long to answer. Try again in a moment.'
  } else if (CERTIFICATE_CODES.has(code) || code.startsWith('ERR_TLS_CERT')) {
    text = `The server's SSL certificate could not be verified (${message}). Choose SSL mode "require" to encrypt without verifying the certificate.`
  } else if (code.startsWith('ERR_SSL') || /\b(ssl|tls)\b/i.test(message)) {
    text = `SSL connection failed: ${message}. If the server doesn't use SSL, choose SSL mode "prefer" or "disable".`
  } else {
    text = message || 'Connection failed'
  }
  return redact(text, details.password)
}

function redact(text: string, password: string | undefined): string {
  // Very short passwords would mangle ordinary words; drivers don't echo passwords anyway
  if (!password || password.length < 4) return text
  return text.split(password).join('***')
}
