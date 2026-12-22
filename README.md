# Orders Ingestion Backend

A Node.js service that accepts a CSV file of orders, stores a copy in Google Cloud Storage (using Application Default Credentials), validates the rows as a stream, and writes them in batches to a **sharded PostgreSQL** setup (3 shards).

## Tech stack

- Node.js (Express, Multer, csv-parse, pg)
- PostgreSQL 17 (3 instances via Docker Compose, used as shards)
- Google Cloud Storage with Application Default Credentials (ADC)

## How it works

```
POST /upload-orders (CSV)
        |
        v
  save to temp file --> upload to Google Cloud Storage (ADC)
        |
        v
  stream CSV row by row --> validate --+--> invalid: written to rejected/*.jsonl
                                       |
                                       +--> valid: collected into batches of 1000
                                                    |
                                                    v
                                      shard router: hash(customer_id) % 3
                                                    |
                                    +---------------+---------------+
                                    v               v               v
                                 shard 0         shard 1         shard 2
                          (one transaction per shard per batch)
```

## Prerequisites

- Node.js 20.6 or newer (uses `node --env-file`)
- Docker Desktop
- Google Cloud SDK (`gcloud`)
- A Google Cloud project with billing enabled

## Setup and run

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Start the three PostgreSQL shards**

   ```bash
   docker compose up -d
   ```

3. **Create the schema on every shard** (PowerShell; wait about 10 seconds after step 2)

   ```powershell
   foreach ($s in "shard0","shard1","shard2") {
     Get-Content schema.sql | docker compose exec -T $s psql -U postgres -d orders
   }
   ```

   Bash equivalent:

   ```bash
   for s in shard0 shard1 shard2; do
     docker compose exec -T $s psql -U postgres -d orders < schema.sql
   done
   ```

4. **Configure Google Cloud** (see the ADC section below), then create a bucket:

   ```bash
   gcloud storage buckets create gs://BUCKET_NAME --location=asia-south1
   ```

5. **Create `.env`** from the example and set your bucket name:

   ```bash
   cp .env.example .env
   ```

6. **Generate test data** (10,000 orders, every 100th row intentionally invalid):

   ```bash
   node generate.js
   ```

7. **Start the server**

   ```bash
   node --env-file=.env server.js
   ```

8. **Upload the file** (form-data field name must be `file`):

   ```bash
   curl -F "file=@orders.csv" http://localhost:3000/upload-orders
   ```

   Expected response for the generated file:

   ```json
   {
     "valid": 9900,
     "invalid": 100,
     "inserted": 9900,
     "gcsObject": "orders/<uuid>-orders.csv",
     "rejectedFile": "rejected/<timestamp>-orders.csv.jsonl"
   }
   ```

## API

| Method | Path | Description |
|---|---|---|
| POST | `/upload-orders` | Accepts a CSV (multipart field `file`), uploads it to GCS, validates and stores the rows |

Error responses:

| Status | Meaning |
|---|---|
| 400 | No file uploaded, or the CSV is malformed |
| 502 | Upload to Google Cloud Storage failed |
| 500 | Database error (the response includes how many rows were inserted before the failure) |

## CSV format

```
order_id,customer_id,order_date,order_amount,status
A1,C1,2026-12-01T10:00:00Z,250.50,PAID
```

A row is rejected if any of these hold:

- `order_id` or `customer_id` is empty
- `order_date` is not a parseable date
- `order_amount` is not a non-negative number with at most 2 decimals
- `status` is not one of `PENDING`, `PAID`, `CANCELLED`

## Database schema

See [`schema.sql`](schema.sql).

```sql
CREATE TABLE IF NOT EXISTS orders (
  order_id     TEXT PRIMARY KEY,
  customer_id  TEXT NOT NULL,
  order_date   TIMESTAMPTZ NOT NULL,
  order_amount NUMERIC(12,2) NOT NULL,
  status       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id);
```

- `NUMERIC(12,2)` is used for money to avoid floating-point rounding errors.
- `TIMESTAMPTZ` stores dates with their time zone.
- The primary key on `order_id` enforces uniqueness and supports idempotent inserts.
- The index on `customer_id` supports looking up all orders for a customer.

## How Google ADC is configured

The application never reads a key file or a secret. The Google client library (`new Storage()`) automatically finds the credentials created by:

```bash
gcloud auth login
gcloud config set project PROJECT_ID
gcloud auth application-default login
```

The last command stores user credentials in a local file outside the repository. When deployed on Google Cloud (Cloud Run, GKE, Compute Engine), the same code uses the attached service account or workload identity without any code change. The only configuration in `.env` is the bucket name, which is not a secret.

## Sharding strategy

**Approach:** application-level sharding with a hash of `customer_id`.

```js
shard = md5(customer_id).readUInt32BE(0) % 3
```

**Why `customer_id`:**

- All orders of a customer live on one shard, so "get orders for a customer" needs only one database.
- Hashing spreads customers evenly. With the 500 test customers, the three shards ended up with 3360, 3320 and 3220 rows.
- It avoids the hot spot of time-based sharding, where all new orders hit the newest shard.

**Routing and inserts:** each batch of 1000 valid rows is split into one group per shard. Each group is inserted with a single multi-row statement (`INSERT ... SELECT FROM unnest(...)`) inside its own transaction, and the shards are written in parallel.

**Trade-offs and limitations:**

- A very large customer could make one shard larger than the others.
- Looking up an order by `order_id` alone would need to query all shards, because the shard is chosen by customer.
- Uniqueness of `order_id` is enforced per shard, not globally.
- There is no cross-shard transaction: if one shard fails, the others may already have committed. The upload then returns an error with a partial `inserted` count. Re-uploading the file is safe (see below).
- Changing the number of shards changes the result of `hash % N`, so existing data would have to be moved. Consistent hashing or a shard-mapping table would reduce this cost.

## Performance

- **Streaming:** the file is read as a stream and processed one row at a time, so it is never fully loaded into memory.
- **Batching:** rows are inserted 1000 at a time, not one by one.
- **Transactions:** each shard's part of a batch is written in one transaction and rolled back on error.

## Error handling and logging

- Invalid rows do not stop processing. They are written, one JSON object per line, to `rejected/<timestamp>-<filename>.jsonl`.
- Logs include: GCS upload start and finish, progress after every batch, a final summary with duration and counts, and any error with the file name.
- Failures in GCS upload, CSV parsing and database inserts each return a different status code and message.
- Temporary uploaded files are deleted after each request.

## Idempotency

Inserts use `ON CONFLICT (order_id) DO NOTHING`. Uploading the same file again, or retrying after a partial failure, inserts only the missing rows and never creates duplicates. Re-uploading the same file does store another copy in GCS under a new unique name.

## Design decisions

- **CSV instead of Excel:** simpler to stream and smaller to process.
- **Multer saves to disk first:** this lets the file be uploaded to GCS and parsed from the same copy without holding it in memory.
- **`unnest` batch insert:** one statement and one round trip per shard per batch.
- **Synchronous processing:** the request returns after processing completes, which is fine for about 10,000 rows. For much larger files, I would return `202 Accepted` with a job id and process in a background worker.

## Project structure

```
server.js        Express app and upload route
validate.js      Row validation
db.js            Shard pools, routing, batch inserts
storage.js       Google Cloud Storage upload
generate.js      Generates a 10,000-row test file
schema.sql       Database schema (applied to every shard)
docker-compose.yml   Three PostgreSQL shards
.env.example     Environment variable template
```
