const { Pool } = require("pg");
const crypto = require("crypto");

const pools = [5433, 5434, 5435].map((port) =>
  new Pool({ connectionString: `postgres://postgres:localdev@localhost:${port}/orders` })
);

function getShard(customerId) {
  const hash = crypto.createHash("md5").update(customerId).digest();
  return hash.readUInt32BE(0) % pools.length;
}

async function insertIntoShard(pool, rows) {
  const col = (name) => rows.map((r) => r[name]);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO orders (order_id, customer_id, order_date, order_amount, status)
       SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::numeric[], $5::text[])
       ON CONFLICT (order_id) DO NOTHING`,
      [col("order_id"), col("customer_id"), col("order_date"), col("order_amount"), col("status")]
    );
    await client.query("COMMIT");
    return result.rowCount;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function insertBatch(rows) {
  const groups = pools.map(() => []);
  for (const row of rows) groups[getShard(row.customer_id)].push(row);

  // wait for every shard to finish, even if one fails
  const results = await Promise.allSettled(
    groups.map((group, i) => (group.length ? insertIntoShard(pools[i], group) : 0))
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return results.reduce((sum, r) => sum + r.value, 0);
}

module.exports = { insertBatch, getShard };