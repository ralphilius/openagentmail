import { DurableObject } from "cloudflare:workers";

export type ControlPlaneValue = string | number | null;
type SqlValue = ControlPlaneValue;

function sqlValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" || typeof value === "number") return value;
  return String(value);
}

const migrationStatements = [
  `CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    api_key_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    key_hash TEXT NOT NULL UNIQUE,
    name TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS inboxes (
    inbox_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    email TEXT NOT NULL UNIQUE,
    display_name TEXT,
    client_id TEXT,
    status TEXT,
    deactivate_at TEXT,
    signature_json TEXT,
    metadata_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_inboxes_org_client_id
    ON inboxes(organization_id, client_id)
    WHERE client_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_inboxes_org_created
    ON inboxes(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS webhooks (
    webhook_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    url TEXT NOT NULL,
    event_types_json TEXT NOT NULL,
    inbox_ids_json TEXT,
    pod_ids_json TEXT,
    custom_headers_json TEXT,
    metadata_json TEXT,
    secret TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    client_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_webhooks_org_client_id
    ON webhooks(organization_id, client_id)
    WHERE client_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_webhooks_org_created
    ON webhooks(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    inbox_id TEXT,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_org_created
    ON events(organization_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_inbox_created
    ON events(inbox_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES webhooks(webhook_id),
    event_id TEXT NOT NULL REFERENCES events(event_id),
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    response_status INTEGER,
    response_body TEXT,
    last_error TEXT,
    last_attempt_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(webhook_id, event_id)
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_index (
    provider_message_id TEXT PRIMARY KEY,
    inbox_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbound_index_inbox
    ON outbound_index(inbox_id)`,
];

export class ControlPlane extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
    const version = this.sql.exec<{ version: number }>("SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations").one().version;
    if (version < 1) {
      for (const statement of migrationStatements) this.sql.exec(statement);
      this.sql.exec("INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (1, ?)", new Date().toISOString());
    }
  }

  query(sql: string, params: ControlPlaneValue[]): { results: Array<Record<string, ControlPlaneValue>>; rowsWritten: number } {
    const cursor = this.sql.exec<Record<string, SqlStorageValue>>(sql, ...params.map(sqlValue));
    return {
      results: cursor.toArray() as Array<Record<string, ControlPlaneValue>>,
      rowsWritten: cursor.rowsWritten,
    };
  }
}
