import type { Config, ConnectionConfig, AIProviderConfig } from '../config'
import type { StoredSettings } from './store'

// Returns the plaintext secret, or undefined when there is none or it cannot be decrypted.
export type Decrypt = (ciphertext: string | null) => string | undefined

// Turn stored settings into the Config the rest of the app reads through the config getters.
// Auth is off, so iam.ts grants every permission. Every connection is lazy, so an
// unreachable server never stops startup.
export function buildSettingsConfig(settings: StoredSettings, decrypt: Decrypt): Config {
  const connections: ConnectionConfig[] = settings.servers.flatMap((server) =>
    server.databases.map((database) => ({
      id: `${server.id}/${database}`,
      name: `${server.name} / ${database}`,
      host: server.host,
      port: server.port,
      database,
      username: server.username,
      password: decrypt(server.password),
      ssl_mode: server.ssl_mode,
      ssl_ca: server.ssl_ca ?? undefined,
      ssl_cert: server.ssl_cert ?? undefined,
      ssl_key: server.ssl_key ?? undefined,
      color: server.color ?? undefined,
      lazy: true,
      server_id: server.id,
      server_name: server.name,
    }))
  )

  const providers: AIProviderConfig[] = settings.ai_providers.map((p) => ({
    id: p.id,
    vendor: p.vendor,
    name: p.name ?? undefined,
    model: p.model,
    api_key: decrypt(p.api_key),
    base_url: p.base_url ?? undefined,
  }))

  return {
    users: [],
    groups: [],
    labels: [],
    agents: [],
    iam: [],
    connections,
    auth: undefined,
    ai: providers.length > 0 ? { providers } : undefined,
  }
}
