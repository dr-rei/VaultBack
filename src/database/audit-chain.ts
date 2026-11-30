import crypto from 'node:crypto';

// Tamper evidence for audit_logs. Each chained row carries a sequence number, the previous row's hash and
// an HMAC-SHA256 over its own fields and that previous hash. The HMAC key is derived from the application
// encryption key with HKDF under its own label, so it is never the key that encrypts credentials.
//
// Rows written before the chain existed form the "pre-chain" segment (sequence NULL). They are not
// re-signed one by one: the first chained row (the genesis row, action audit.chain.started) records how
// many pre-chain rows existed and an HMAC digest over them. Any later change, insert or removal in that
// segment is detected; what happened to those rows before the upgrade cannot be proven.
//
// The latest sequence and hash are also kept, with their own HMAC, in the one-row audit_chain_head table, so
// removing rows from the end of the chain is detected as well.

export const AUDIT_CHAIN_LABEL = 'vaultback-audit-chain-v1';
export const AUDIT_CHAIN_GENESIS_ACTION = 'audit.chain.started';
export const AUDIT_GENESIS_PREV_HASH = '0'.repeat(64);

export type AuditOutcome = 'success' | 'failure';
export type AuditEntry = {
  userId: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: unknown;
  ip?: string | null;
  outcome?: AuditOutcome;
  actorName?: string | null;
};
export type AuditRow = {
  id: string; sequence: number | null; prev_hash: string | null; hash: string | null; created_at: string;
  user_id: string | null; actor_name: string | null; ip: string | null; outcome: string | null;
  action: string; entity_type: string | null; entity_id: string | null; metadata_json: string | null;
};
export type AuditBrokenLink = { sequence: number | null; id: string | null; createdAt: string | null; action: string | null; reason: 'genesis_missing' | 'pre_chain_modified' | 'sequence_gap' | 'prev_hash_mismatch' | 'hash_mismatch' | 'head_mismatch'; message: string };
export type AuditVerification = {
  status: 'intact' | 'broken';
  checkedAt: string;
  totalRows: number;
  preChainRows: number;
  chainedRows: number;
  headSequence: number | null;
  chainStartedAt: string | null;
  firstBroken: AuditBrokenLink | null;
};

/** Minimal query surface, so the same code works on the live database and on a staged import. */
export type AuditStore = { all(sql: string, params?: unknown[]): any[]; run(sql: string, params?: unknown[]): void };

export const AUDIT_ROW_COLUMNS = 'id,sequence,prev_hash,hash,created_at,user_id,actor_name,ip,outcome,action,entity_type,entity_id,metadata_json';

/** HKDF-SHA256 from the 32-byte application key material, with a label used for nothing else. */
export function deriveAuditChainKey(masterKey: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, Buffer.from('vaultback-audit-salt'), Buffer.from(AUDIT_CHAIN_LABEL), 32));
}

/** The same derivation from the raw key string stored in .encryption-key or APP_ENCRYPTION_KEY. */
export function deriveAuditChainKeyFromSecret(secret: string): Buffer {
  return deriveAuditChainKey(crypto.createHash('sha256').update(secret).digest());
}

function fieldsOf(row: Omit<AuditRow, 'sequence' | 'prev_hash' | 'hash'>) {
  return [row.id, row.created_at, row.user_id ?? null, row.actor_name ?? null, row.ip ?? null, row.outcome ?? null, row.action, row.entity_type ?? null, row.entity_id ?? null, row.metadata_json ?? null];
}

export function auditRowHash(key: Buffer, row: AuditRow) {
  return crypto.createHmac('sha256', key).update(JSON.stringify(['row', row.sequence, row.prev_hash, ...fieldsOf(row)])).digest('hex');
}

function headMac(key: Buffer, sequence: number, hash: string) {
  return crypto.createHmac('sha256', key).update(JSON.stringify(['head', sequence, hash])).digest('hex');
}

/** One HMAC over every pre-chain row in id order. */
export function preChainDigest(key: Buffer, rows: AuditRow[]) {
  const hmac = crypto.createHmac('sha256', key).update('pre-chain');
  for (const row of rows) hmac.update(JSON.stringify(fieldsOf(row))).update('\n');
  return hmac.digest('hex');
}

/** Failure rows are recognisable from the action name or a result field, unless the writer says otherwise. */
export function inferAuditOutcome(action: string, metadata: unknown): AuditOutcome {
  if (/(_|\.)(failed|rejected|denied)$/.test(action)) return 'failure';
  const result = metadata && typeof metadata === 'object' ? String((metadata as any).result || '') : '';
  return result === 'failed' || result === 'rejected' ? 'failure' : 'success';
}

function readPreChain(store: AuditStore) {
  return store.all(`SELECT ${AUDIT_ROW_COLUMNS} FROM audit_logs WHERE sequence IS NULL ORDER BY id`) as AuditRow[];
}

export const AUDIT_CHAIN_HEAD_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS audit_chain_head (id INTEGER PRIMARY KEY CHECK (id = 1), sequence INTEGER NOT NULL, hash TEXT NOT NULL, mac TEXT NOT NULL)';

function readHead(store: AuditStore): { sequence: number; hash: string; mac: string } | null {
  const row = store.all('SELECT sequence, hash, mac FROM audit_chain_head WHERE id = 1')[0];
  return row ? { sequence: Number(row.sequence), hash: String(row.hash), mac: String(row.mac) } : null;
}

function writeHead(store: AuditStore, key: Buffer, sequence: number, hash: string) {
  store.run('INSERT INTO audit_chain_head (id, sequence, hash, mac) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET sequence = excluded.sequence, hash = excluded.hash, mac = excluded.mac', [sequence, hash, headMac(key, sequence, hash)]);
}

function lastChained(store: AuditStore): AuditRow | undefined {
  return store.all(`SELECT ${AUDIT_ROW_COLUMNS} FROM audit_logs WHERE sequence IS NOT NULL ORDER BY sequence DESC LIMIT 1`)[0] as AuditRow | undefined;
}

function insertChained(store: AuditStore, key: Buffer, previous: AuditRow | undefined, fields: Omit<AuditRow, 'sequence' | 'prev_hash' | 'hash'>) {
  const row: AuditRow = { ...fields, sequence: previous ? Number(previous.sequence) + 1 : 1, prev_hash: previous?.hash || AUDIT_GENESIS_PREV_HASH, hash: null };
  row.hash = auditRowHash(key, row);
  store.run(`INSERT INTO audit_logs (${AUDIT_ROW_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [row.id, row.sequence, row.prev_hash, row.hash, row.created_at, row.user_id, row.actor_name, row.ip, row.outcome, row.action, row.entity_type, row.entity_id, row.metadata_json]);
  writeHead(store, key, row.sequence as number, row.hash);
  return row;
}

/** Writes the genesis row once. Existing rows become the pre-chain segment anchored by its digest. */
export function startAuditChain(store: AuditStore, key: Buffer, now: string) {
  const existing = lastChained(store);
  if (existing) return existing;
  // A recorded head with no chained rows means the chain was started and its rows were then removed. Starting a new
  // genesis here would hide that; leave the log as it is so verification reports the missing rows.
  if (readHead(store)) return undefined;
  const preChain = readPreChain(store);
  return insertChained(store, key, undefined, {
    id: crypto.randomUUID(), created_at: now, user_id: null, actor_name: null, ip: null, outcome: 'success', action: AUDIT_CHAIN_GENESIS_ACTION,
    entity_type: null, entity_id: null,
    metadata_json: JSON.stringify({ preChainRows: preChain.length, preChainDigest: preChainDigest(key, preChain), algorithm: 'HMAC-SHA256', keyDerivation: `HKDF-SHA256 (${AUDIT_CHAIN_LABEL})` })
  });
}

/** Appends one chained row. The caller runs this inside a transaction. */
export function appendAuditRow(store: AuditStore, key: Buffer, entry: AuditEntry, now: string) {
  store.run(AUDIT_CHAIN_HEAD_TABLE_SQL);
  // When every chained row was removed, keep numbering after the recorded head instead of starting a new genesis.
  const head = readHead(store);
  const previous = lastChained(store) || (head ? { sequence: head.sequence, hash: head.hash } as AuditRow : startAuditChain(store, key, now));
  const metadataJson = entry.metadata === undefined || entry.metadata === null ? null : JSON.stringify(entry.metadata);
  return insertChained(store, key, previous, {
    id: crypto.randomUUID(), created_at: now, user_id: entry.userId || null, actor_name: entry.actorName ? String(entry.actorName).slice(0, 200) : null,
    ip: entry.ip ? String(entry.ip).slice(0, 64) : null, outcome: entry.outcome || inferAuditOutcome(entry.action, entry.metadata),
    action: String(entry.action).slice(0, 200), entity_type: entry.entityType || null, entity_id: entry.entityId ? String(entry.entityId).slice(0, 200) : null, metadata_json: metadataJson
  });
}

/** Walks the whole log and reports the first broken link, if any. */
export function verifyAuditChain(store: AuditStore, key: Buffer, now: string): AuditVerification {
  const preChain = readPreChain(store);
  const chained = store.all(`SELECT ${AUDIT_ROW_COLUMNS} FROM audit_logs WHERE sequence IS NOT NULL ORDER BY sequence`) as AuditRow[];
  const base = { checkedAt: now, totalRows: preChain.length + chained.length, preChainRows: preChain.length, chainedRows: chained.length, headSequence: chained.length ? Number(chained[chained.length - 1].sequence) : null, chainStartedAt: chained[0]?.created_at || null };
  const broken = (row: AuditRow | null, reason: AuditBrokenLink['reason'], message: string): AuditVerification => ({ ...base, status: 'broken', firstBroken: { sequence: row?.sequence ?? null, id: row?.id ?? null, createdAt: row?.created_at ?? null, action: row?.action ?? null, reason, message } });
  const genesis = chained[0];
  if (!genesis || Number(genesis.sequence) !== 1 || genesis.action !== AUDIT_CHAIN_GENESIS_ACTION) return broken(genesis || null, 'genesis_missing', 'The first chained audit row is missing or is not the chain start.');
  let previous: AuditRow | undefined;
  for (const row of chained) {
    const expectedSequence = previous ? Number(previous.sequence) + 1 : 1;
    if (Number(row.sequence) !== expectedSequence) return broken(row, 'sequence_gap', `Expected sequence ${expectedSequence} but found ${row.sequence}: rows are missing.`);
    if (row.prev_hash !== (previous?.hash || AUDIT_GENESIS_PREV_HASH)) return broken(row, 'prev_hash_mismatch', 'The row does not link to the previous row.');
    const expected = auditRowHash(key, row);
    if (!row.hash || row.hash.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(row.hash), Buffer.from(expected))) return broken(row, 'hash_mismatch', 'The row content does not match its hash: it was changed, or the encryption key differs from the one that wrote it.');
    if (row === genesis) {
      let anchor: { preChainRows?: number; preChainDigest?: string } = {};
      try { anchor = JSON.parse(row.metadata_json || '{}'); } catch {}
      if (Number(anchor.preChainRows) !== preChain.length || anchor.preChainDigest !== preChainDigest(key, preChain)) return broken(row, 'pre_chain_modified', `Rows written before the chain started were changed, added or removed (expected ${anchor.preChainRows}, found ${preChain.length}).`);
    }
    previous = row;
  }
  const head = readHead(store);
  const last = chained[chained.length - 1];
  if (!head || head.sequence !== Number(last.sequence) || head.hash !== last.hash || head.mac !== headMac(key, head.sequence, head.hash)) return broken(last, 'head_mismatch', head && head.sequence > Number(last.sequence) ? `Rows after sequence ${last.sequence} were removed.` : 'The recorded chain head does not match the last row.');
  return { ...base, status: 'intact', firstBroken: null };
}

/** Adapter for a raw sql.js database, used while preparing a staged full import. */
export function sqlJsAuditStore(database: { prepare(sql: string): any; run(sql: string, params?: any): any }): AuditStore {
  return {
    all(sql, params = []) {
      const statement = database.prepare(sql);
      try { statement.bind(params as any); const rows: any[] = []; while (statement.step()) rows.push(statement.getAsObject()); return rows; } finally { statement.free(); }
    },
    run(sql, params = []) { database.run(sql, params as any); }
  };
}

const CSV_COLUMNS = ['sequence', 'id', 'created_at', 'user_id', 'actor_name', 'ip', 'outcome', 'action', 'entity_type', 'entity_id', 'metadata_json', 'prev_hash', 'hash'] as const;

/** CSV for spreadsheets. Cells that a spreadsheet would run as a formula get a leading apostrophe. */
export function auditRowsToCsv(rows: AuditRow[]) {
  const cell = (value: unknown) => {
    let text = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [CSV_COLUMNS.join(','), ...rows.map(row => CSV_COLUMNS.map(column => cell((row as any)[column])).join(','))].join('\r\n') + '\r\n';
}
