# BloodDB v0.1

An original, standalone, compact relational database engine written in the **Blood** programming language (`anomalyco/blood`, pinned toolchain `v0.0.25`), implementing MySQL v10 wire-protocol compatibility (`mysql2` text & binary prepared statements), exact fixed-point `DECIMAL` money math, PK/secondary/FULLTEXT indexes, explicit transactions with rollback & savepoints, row-level locking with wait-for deadlock detection, and checksummed WAL crash recovery.

## Pinned Toolchain

- Compiler: `blood 0.0.25 (store vintage #e480e909)` from `https://github.com/anomalyco/blood/releases`
- Archive: `blood-0.0.25-linux-x86_64.tar.gz`
- Verified SHA-256: `0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84`
- Native toolchain: Clang 18 / LLD 18 (Linux x86_64)

## Build

```bash
export PATH="/path/to/blood-v0.0.25:$PATH"
blood check
blood test
blood build --release -o blooddb
```

The release build produces a self-contained ~1.1 MB native binary (`./blooddb`) with zero runtime dependencies beyond libc.

## Run

BloodDB **fails closed by default**, even on loopback: a non-empty `mysql_native_password` credential is required before the TCP listener will start. Configure credentials via environment variables (`BLOODDB_PASSWORD`) or `--password-file` / `BLOODDB_PASSWORD_FILE` (command-line `--password` is rejected so secrets are never exposed in process arguments).

```bash
BLOODDB_USER=root BLOODDB_PASSWORD='your-strong-secret' \
  ./blooddb --port 3307 --data ./blooddb-data --db app_db
```

Options:
- `--port <u16>` — TCP loopback port (default: `3307`)
- `--data <dir>` — durable WAL + snapshot data directory (default: `./blooddb-data`)
- `--db <name>` — optional default database to pre-create on startup
- `--user <name>` / `BLOODDB_USER` — MySQL username (default: `root`, must be non-empty)
- `--password-file <path>` / `BLOODDB_PASSWORD_FILE` — read `mysql_native_password` secret from a file (only trailing CR/LF line endings trimmed)
- `BLOODDB_PASSWORD` — `mysql_native_password` secret via environment variable (required if no password file is set; startup fails if absent or empty)
- `--workers <n>` — bounded connection worker count (default: `32`, range `1..=256`)
- `--no-fsync` — disable per-commit `fsync` (faster for ephemeral test fixtures; default is `fsync=on`)

Connect with any standard MySQL / `mysql2` client (`host: 127.0.0.1`, `port: 3307`, `user: root`, `password: <configured secret>`). Idle unauthenticated sockets are closed after a 5-second handshake timeout.

## Web Admin Panel (phpMyAdmin-style)

BloodDB includes a standalone web administration panel under `admin/` that connects directly over the native MySQL v10 wire protocol:

```bash
cd admin
npm install
BLOODDB_HOST=127.0.0.1 BLOODDB_PORT=3307 ADMIN_PORT=8088 npm start
```

Open `http://127.0.0.1:8088` and sign in with your BloodDB credentials. Features include:
- **Database & Table Explorer**: create/drop databases, visual table creator, column & index management (`ADD`/`MODIFY`/`DROP COLUMN`, `CREATE`/`DROP INDEX`), rename/truncate/drop tables.
- **Row Browser & CRUD**: paginated grid, column sorting, parameterized filtering (`=`, `!=`, `LIKE`, `>`, `<`, `IS NULL`), inline row editor with `NULL` toggles, exact `DECIMAL`/`BIGINT` preservation, single & bulk delete.
- **SQL Console**: multi-statement execution with optional transaction wrapping (auto-rollback on error), query history, and per-statement timing.
- **Export & Import**: table export to SQL, CSV, or JSON; full-database `.sql` export and `.sql` script import.
- **Operations & Diagnostics**: live `SHOW STATUS` dashboard with auto-refresh, `GLOBAL`/`SESSION` `SHOW VARIABLES`, one-click `CHECKPOINT`, and online `BACKUP TO` with manifest inspection (restricted to `BLOODDB_BACKUP_ROOT`).

Run the admin panel end-to-end test suite against `./blooddb`:
```bash
node tests/admin_panel_test.mjs
```

## Reproducible Tests & Benchmarks

1. **Blood unit & engine integration tests:**
   ```bash
   blood test
   ```
2. **End-to-end wire-protocol, concurrency, FULLTEXT, DECIMAL, idempotency & `SIGKILL` WAL crash-recovery test:**
   ```bash
   NODE_PATH=/path/to/node_modules node tests/e2e_wire_test.mjs
   ```
3. **Synthetic OLTP workload benchmark (run against BloodDB or MariaDB on loopback TCP):**
   ```bash
   BLOODDB_USER=root BLOODDB_PASSWORD='your-strong-secret' \
     BENCH_TARGET=blooddb BENCH_PORT=3307 BENCH_DATA_DIR=./blooddb-data \
     NODE_PATH=/path/to/node_modules node bench/oltp_bench.mjs
   ```

## Architecture

| Module | Responsibility |
|---|---|
| `decimal.blood` | Exact fixed-point `i64` + scale decimal math (`HALF_UP` rescaling, no IEEE-754 money drift) |
| `value.blood` | Core `Value` / `ColType` types, SQL comparison, type coercion |
| `lexer.blood` | MySQL-dialect SQL tokenizer |
| `ast.blood` | SQL AST (DDL, DML, joins, subqueries, CTEs, FULLTEXT, generated columns, FKs) |
| `parser.blood` | Recursive-descent SQL parser |
| `storage.blood` | Row slots, hash/unique/PK indexes, inverted FULLTEXT postings, row-level lock manager + cycle deadlock detector, transaction overlay & savepoints |
| `wal.blood` | Checksummed append-only WAL (`BDBW` frames) with `fsync` and crash replay |
| `eval.blood` | SQL expression & scalar function evaluator (`COALESCE`, `JSON_EXTRACT`, `DATE_FORMAT`, `LAST_INSERT_ID`, etc.) |
| `exec.blood` | Query/DML/DDL executor, indexed & FULLTEXT pushdown scans, joins, aggregation, virtual `information_schema` |
| `mysql_proto.blood` | Native MySQL v10 wire server (`COM_QUERY`, `COM_STMT_PREPARE`/`EXECUTE`, text & binary resultsets, wrapping `u8` sequence numbers) |
| `main.blood` | CLI, WAL recovery on boot, bounded 32-worker `std.tasks` TCP server with linear FD ownership |
