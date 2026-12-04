const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS pbe_order_email_index (
  order_id TEXT PRIMARY KEY,
  buyer_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const CREATE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_pbe_order_email_index_email_created
  ON pbe_order_email_index(buyer_email, created_at DESC)`;

const UPSERT_ORDER_SQL = `INSERT INTO pbe_order_email_index (order_id, buyer_email, status, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(order_id) DO UPDATE SET
    buyer_email = excluded.buyer_email,
    status = excluded.status,
    created_at = CASE
      WHEN ? = 1 THEN excluded.created_at
      WHEN pbe_order_email_index.created_at <> '' THEN pbe_order_email_index.created_at
      ELSE excluded.created_at
    END,
    updated_at = excluded.updated_at`;

const LIST_BY_EMAIL_SQL = `SELECT order_id FROM pbe_order_email_index
  WHERE buyer_email = ?
  ORDER BY created_at DESC, updated_at DESC, order_id DESC
  LIMIT ?`;

const schemaReadyByDb = new WeakMap();

const normalizeEmail = (value) => {
  const email = String(value || "").trim().toLowerCase();
  return EMAIL_PATTERN.test(email) ? email : "";
};

const normalizeOrderRecord = (order) => {
  const orderId = String(order?.id || "").trim();
  const buyerEmail = normalizeEmail(order?.buyerEmail);
  if (!orderId || !buyerEmail) return null;
  const status = String(order?.status || "").trim();
  const explicitCreatedAt = String(order?.createdAt || "").trim();
  const fallbackIso = new Date().toISOString();
  const createdAt = explicitCreatedAt || String(order?.paidAt || order?.updatedAt || fallbackIso).trim();
  const updatedAt = String(order?.updatedAt || order?.paidAt || createdAt).trim();
  return { orderId, buyerEmail, status, createdAt, updatedAt, hasExplicitCreatedAt: Boolean(explicitCreatedAt) };
};

const boundedLimitFor = (limit) => Math.max(1, Math.min(1000, Math.floor(Number(limit) || 200)));
const compareDesc = (left, right) => (right > left ? 1 : right < left ? -1 : 0);

/** Create a D1-backed email-to-order index store for fast account order lookups. */
export const createD1OrderEmailIndex = ({ database, authoritative = false } = {}) => {
  if (!database || typeof database.prepare !== "function") {
    throw new Error("createD1OrderEmailIndex requires a D1 database binding.");
  }

  const ensureSchema = () => {
    let promise = schemaReadyByDb.get(database);
    if (!promise) {
      promise = (async () => {
        await database.prepare(CREATE_TABLE_SQL).run();
        await database.prepare(CREATE_INDEX_SQL).run();
        return { ok: true };
      })().catch((error) => {
        schemaReadyByDb.delete(database);
        throw error;
      });
      schemaReadyByDb.set(database, promise);
    }
    return promise;
  };

  const recordOrder = async (order) => {
    const record = normalizeOrderRecord(order);
    if (!record) return false;
    await ensureSchema();
    await database.prepare(UPSERT_ORDER_SQL).bind(
      record.orderId,
      record.buyerEmail,
      record.status,
      record.createdAt,
      record.updatedAt,
      record.hasExplicitCreatedAt ? 1 : 0,
    ).run();
    return true;
  };

  const listOrderIdsByEmail = async (email, { limit = 200 } = {}) => {
    const normalized = normalizeEmail(email);
    if (!normalized) return [];
    await ensureSchema();
    const result = await database.prepare(LIST_BY_EMAIL_SQL).bind(normalized, boundedLimitFor(limit)).all();
    const rows = Array.isArray(result?.results) ? result.results : [];
    return rows.map((row) => String(row?.order_id || "").trim()).filter(Boolean);
  };

  return { authoritative: Boolean(authoritative), ensureSchema, recordOrder, listOrderIdsByEmail };
};

/** Create an in-memory email-to-order index store for tests and local runs. */
export const createMemoryOrderEmailIndex = ({ authoritative = false } = {}) => {
  const records = new Map();
  const ensureSchema = async () => ({ ok: true });

  const recordOrder = async (order) => {
    const record = normalizeOrderRecord(order);
    if (!record) return false;
    const existing = records.get(record.orderId);
    const createdAt = !record.hasExplicitCreatedAt && existing?.createdAt ? existing.createdAt : record.createdAt;
    records.set(record.orderId, {
      orderId: record.orderId,
      buyerEmail: record.buyerEmail,
      status: record.status,
      createdAt,
      updatedAt: record.updatedAt,
    });
    return true;
  };

  const listOrderIdsByEmail = async (email, { limit = 200 } = {}) => {
    const normalized = normalizeEmail(email);
    if (!normalized) return [];
    return [...records.values()]
      .filter((entry) => entry.buyerEmail === normalized)
      .sort((left, right) =>
        compareDesc(left.createdAt, right.createdAt)
        || compareDesc(left.updatedAt, right.updatedAt)
        || compareDesc(left.orderId, right.orderId)
      )
      .slice(0, boundedLimitFor(limit))
      .map((entry) => entry.orderId);
  };

  return { authoritative: Boolean(authoritative), ensureSchema, recordOrder, listOrderIdsByEmail, _debug: { records } };
};
