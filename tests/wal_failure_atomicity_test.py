#!/usr/bin/env python3
"""
Repeatable E2E failure-injection regression for WAL write/fsync atomicity:
1. 4/4 RLIMIT_FSIZE + ignored SIGXFSZ repro: autocommit UPDATE fails with ER_DISK_FULL (1021),
   second connection never sees the failed write, WAL tail is truncated back cleanly,
   restoring limit allows new INSERT that survives SIGKILL + restart.
2. Same guarantees for DDL, explicit transactions, SET autocommit=1 implicit commits,
   and 8 concurrent queued writers hitting RLIMIT_FSIZE simultaneously.
"""
import json
import os
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time

REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.environ.get("BLOODDB_BIN", os.path.join(REPO_DIR, "blooddb"))
PW = os.environ.get("BLOODDB_TEST_PASSWORD", "wal-atomicity-pw")
NODE_ENV = dict(os.environ)


def start_srv(port: int, data_dir: str) -> subprocess.Popen:
    def preexec() -> None:
        signal.signal(signal.SIGXFSZ, signal.SIG_IGN)

    env = dict(os.environ, BLOODDB_PASSWORD=PW)
    proc = subprocess.Popen(
        [BIN, "--port", str(port), "--data", data_dir, "--user", "root"],
        env=env,
        preexec_fn=preexec,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 5.0
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"server exited early: {proc.stderr.read()}")
        try:
            run_node(
                f"const m=require('mysql2/promise');"
                f"(async()=>{{const c=await m.createConnection({{host:'127.0.0.1',port:{port},user:'root',password:'{PW}'}});await c.end();}})();"
            )
            return proc
        except subprocess.CalledProcessError:
            time.sleep(0.05)
    raise RuntimeError("server did not become ready in time")


def run_node(js: str) -> str:
    return subprocess.check_output(["node", "-e", js], env=NODE_ENV, text=True).strip()


def test_rlimit_fsize_autocommit_and_recovery(trial: int, port: int) -> None:
    d = tempfile.mkdtemp(prefix=f"blooddb-fsize-{trial}-")
    srv = start_srv(port, d)
    try:
        run_node(
            f"""
            const mysql = require('mysql2/promise');
            (async () => {{
              const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}'}});
              await c.query('CREATE DATABASE rdb');
              await c.query('USE rdb');
              await c.query('CREATE TABLE t (id INT PRIMARY KEY, n INT)');
              await c.query('INSERT INTO t VALUES (1, 1)');
              await c.end();
            }})();
            """
        )
        wal_path = os.path.join(d, "wal.bdb")
        wal_sz = os.path.getsize(wal_path)
        orig_soft, orig_hard = resource.prlimit(srv.pid, resource.RLIMIT_FSIZE)
        resource.prlimit(srv.pid, resource.RLIMIT_FSIZE, (wal_sz + 5, orig_hard))

        step3 = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c1 = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'rdb'}});
                  let errCode = null;
                  try {{ await c1.query('UPDATE t SET n = 99 WHERE id = 1'); }} catch (e) {{ errCode = e.errno || e.code; }}
                  const c2 = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'rdb'}});
                  const [[r]] = await c2.query('SELECT n FROM t WHERE id = 1');
                  await c1.end(); await c2.end();
                  console.log(JSON.stringify({{errCode, seenByC2: Number(r.n)}}));
                }})();
                """
            )
        )
        assert step3["errCode"] == 1021, f"trial {trial}: expected 1021, got {step3}"
        assert step3["seenByC2"] == 1, f"trial {trial}: failed write leaked to c2: {step3}"
        assert os.path.getsize(wal_path) == wal_sz, f"trial {trial}: WAL not repaired back to {wal_sz}"

        resource.prlimit(srv.pid, resource.RLIMIT_FSIZE, (orig_soft, orig_hard))
        run_node(
            f"""
            const mysql = require('mysql2/promise');
            (async () => {{
              const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'rdb'}});
              await c.query('INSERT INTO t VALUES (2, 200)');
              await c.end();
            }})();
            """
        )
        srv.send_signal(signal.SIGKILL)
        srv.wait()

        srv = start_srv(port, d)
        rows = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'rdb'}});
                  const [rows] = await c.query('SELECT id, n FROM t ORDER BY id');
                  await c.end();
                  console.log(JSON.stringify(rows));
                }})();
                """
            )
        )
        assert rows == [{"id": 1, "n": 1}, {"id": 2, "n": 200}], f"trial {trial}: data loss on restart: {rows}"
        print(f"[PASS] trial {trial}: wal_sz={wal_sz}, err=1021, seenByC2=1, recovered={rows}")
    finally:
        try:
            srv.kill()
            srv.wait()
        except Exception:
            pass
        shutil.rmtree(d, ignore_errors=True)


def test_ddl_explicit_tx_and_concurrent_batch_failures(port: int) -> None:
    d = tempfile.mkdtemp(prefix="blooddb-fsize-full-")
    srv = start_srv(port, d)
    try:
        run_node(
            f"""
            const mysql = require('mysql2/promise');
            (async () => {{
              const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}'}});
              await c.query('CREATE DATABASE fdb');
              await c.query('USE fdb');
              await c.query('CREATE TABLE t (id INT PRIMARY KEY, n INT)');
              await c.query('INSERT INTO t VALUES (1, 10)');
              await c.end();
            }})();
            """
        )
        wal_path = os.path.join(d, "wal.bdb")
        wal_sz = os.path.getsize(wal_path)
        orig_soft, orig_hard = resource.prlimit(srv.pid, resource.RLIMIT_FSIZE)
        resource.prlimit(srv.pid, resource.RLIMIT_FSIZE, (wal_sz + 5, orig_hard))

        res = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const cfg = {{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'fdb'}};
                  const c = await mysql.createConnection(cfg);
                  const c2 = await mysql.createConnection(cfg);
                  let ddlErr = null;
                  try {{ await c.query('CREATE TABLE ghost (id INT PRIMARY KEY)'); }} catch (e) {{ ddlErr = e.errno; }}
                  const [tbls] = await c2.query('SHOW TABLES');
                  let txErr = null;
                  await c.query('BEGIN');
                  await c.query('UPDATE t SET n = 777 WHERE id = 1');
                  try {{ await c.query('COMMIT'); }} catch (e) {{ txErr = e.errno; }}
                  const [[rTx]] = await c2.query('SELECT n FROM t WHERE id = 1');
                  let acErr = null;
                  await c.query('SET autocommit = 0');
                  await c.query('UPDATE t SET n = 888 WHERE id = 1');
                  try {{ await c.query('SET autocommit = 1'); }} catch (e) {{ acErr = e.errno; }}
                  const [[rAc]] = await c2.query('SELECT n FROM t WHERE id = 1');
                  const errs = await Promise.all(Array.from({{length: 8}}, async (_, i) => {{
                    const w = await mysql.createConnection(cfg);
                    try {{
                      await w.query('INSERT INTO t VALUES (?, ?)', [100 + i, 900 + i]);
                      return 0;
                    }} catch (e) {{ return e.errno; }}
                    finally {{ await w.end(); }}
                  }}));
                  const [[cnt]] = await c2.query('SELECT COUNT(*) AS n FROM t');
                  await c.end(); await c2.end();
                  console.log(JSON.stringify({{ddlErr, tblCount: tbls.length, txErr, rTx: Number(rTx.n), acErr, rAc: Number(rAc.n), errs, rowCount: Number(cnt.n)}}));
                }})();
                """
            )
        )
        assert res["ddlErr"] == 1021 and res["tblCount"] == 1, f"DDL leaked: {res}"
        assert res["txErr"] == 1021 and res["rTx"] == 10, f"explicit tx leaked: {res}"
        assert res["acErr"] == 1021 and res["rAc"] == 10, f"SET autocommit=1 leaked: {res}"
        assert all(e == 1021 for e in res["errs"]) and res["rowCount"] == 1, f"queued batch leaked: {res}"
        assert os.path.getsize(wal_path) == wal_sz, "WAL size drifted after failures"

        resource.prlimit(srv.pid, resource.RLIMIT_FSIZE, (orig_soft, orig_hard))
        run_node(
            f"""
            const mysql = require('mysql2/promise');
            (async () => {{
              const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'fdb'}});
              await c.query('CREATE TABLE ok_tbl (id INT PRIMARY KEY)');
              await c.query('INSERT INTO ok_tbl VALUES (42)');
              await c.query('BEGIN');
              await c.query('INSERT INTO t VALUES (2, 20)');
              await c.query('COMMIT');
              await c.query('INSERT INTO t VALUES (3, 30)');
              await c.end();
            }})();
            """
        )
        srv.send_signal(signal.SIGKILL)
        srv.wait()

        srv = start_srv(port, d)
        rec = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'fdb'}});
                  const [tRows] = await c.query('SELECT id, n FROM t ORDER BY id');
                  const [oRows] = await c.query('SELECT id FROM ok_tbl ORDER BY id');
                  await c.end();
                  console.log(JSON.stringify({{tRows, oRows}}));
                }})();
                """
            )
        )
        assert rec["tRows"] == [{"id": 1, "n": 10}, {"id": 2, "n": 20}, {"id": 3, "n": 30}], f"T recovery: {rec}"
        assert rec["oRows"] == [{"id": 42}], f"DDL recovery: {rec}"
        print(f"[PASS] DDL/explicit-tx/autocommit=1/8-writer batch + SIGKILL recovery: {rec}")
    finally:
        try:
            srv.kill()
            srv.wait()
        except Exception:
            pass
        shutil.rmtree(d, ignore_errors=True)


def test_review_regressions_ordered_publish_and_set_vars(port: int) -> None:
    d = tempfile.mkdtemp(prefix="blooddb-rev-reg-")
    srv = start_srv(port, d)
    try:
        # 1. Left-to-right SET evaluation:
        #    - SET @enable = 0, autocommit = @enable MUST NOT commit (ROLLBACK undoes write)
        #    - SET @enable = 1, autocommit = @enable under RLIMIT_FSIZE MUST fail with 1021 and publish nothing
        run_node(
            f"""
            const mysql = require('mysql2/promise');
            (async () => {{
              const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}'}});
              await c.query('CREATE DATABASE sdb');
              await c.query('USE sdb');
              await c.query('CREATE TABLE t (id INT PRIMARY KEY, n INT)');
              await c.query('CREATE TABLE noidx (n INT)');
              await c.query('INSERT INTO t VALUES (1, 10)');
              await c.query('SET @enable = 1');
              await c.query('SET autocommit = 0');
              await c.query('UPDATE t SET n = 55 WHERE id = 1');
              await c.query('SET @enable = 0, autocommit = @enable');
              await c.query('ROLLBACK');
              const [[r1]] = await c.query('SELECT n FROM t WHERE id = 1');
              if (Number(r1.n) !== 10) throw new Error('SET prematurely committed: ' + r1.n);
              await c.end();
            }})();
            """
        )

        wal_path = os.path.join(d, "wal.bdb")
        wal_sz = os.path.getsize(wal_path)
        orig_soft, orig_hard = resource.prlimit(srv.pid, resource.RLIMIT_FSIZE)
        resource.prlimit(srv.pid, resource.RLIMIT_FSIZE, (wal_sz + 5, orig_hard))
        res_set = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const cfg = {{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'sdb'}};
                  const c = await mysql.createConnection(cfg);
                  const c2 = await mysql.createConnection(cfg);
                  await c.query('SET @enable = 0');
                  await c.query('SET autocommit = 0');
                  await c.query('UPDATE t SET n = 66 WHERE id = 1');
                  let err = null;
                  try {{ await c.query('SET GLOBAL autocommit = 0, @enable = 1, autocommit = @enable'); }} catch (e) {{ err = e.errno; }}
                  const [[r]] = await c2.query('SELECT n FROM t WHERE id = 1');
                  const c3 = await mysql.createConnection(cfg);
                  const [[acRow]] = await c3.query('SELECT @@autocommit AS ac');
                  await c.end(); await c2.end(); await c3.end();
                  console.log(JSON.stringify({{err, seenByC2: Number(r.n), newConnAc: Number(acRow.ac)}}));
                }})();
                """
            )
        )
        assert res_set["err"] == 1021 and res_set["seenByC2"] == 10 and res_set["newConnAc"] == 1, f"SET write-ahead failed: {res_set}"
        resource.prlimit(srv.pid, resource.RLIMIT_FSIZE, (orig_soft, orig_hard))

        # 2. Concurrent autocommit inserts + deletes on PK table & concurrent insert + TRUNCATE on no-index table
        #    Must match exact state after SIGKILL + restart!
        expected = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const cfg = {{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'sdb'}};
                  const c = await mysql.createConnection(cfg);
                  await c.query('CREATE TABLE slots (id INT PRIMARY KEY, tag VARCHAR(32))');
                  // 8 concurrent autocommit inserts
                  await Promise.all(Array.from({{length: 8}}, async (_, i) => {{
                    const w = await mysql.createConnection(cfg);
                    for (let j = 0; j < 10; j++) {{
                      const id = i * 100 + j + 1;
                      await w.query('INSERT INTO slots VALUES (?, ?)', [id, 'v-' + id]);
                    }}
                    await w.end();
                  }}));
                  // Delete every even-indexed worker's rows and update odd rows
                  await c.query('DELETE FROM slots WHERE id % 2 = 0');
                  await c.query('UPDATE slots SET tag = CONCAT(tag, "-u") WHERE id % 3 = 0');
                  // Concurrent inserts + TRUNCATE on no-index table
                  await Promise.all([
                    (async () => {{
                      const w = await mysql.createConnection(cfg);
                      for (let k = 1; k <= 15; k++) await w.query('INSERT INTO noidx VALUES (?)', [k]);
                      await w.end();
                    }})(),
                    (async () => {{
                      const w = await mysql.createConnection(cfg);
                      await new Promise(r => setTimeout(r, 15));
                      await w.query('TRUNCATE TABLE noidx');
                      await w.end();
                    }})(),
                  ]);
                  const [slotsPre] = await c.query('SELECT id, tag FROM slots ORDER BY id');
                  const [noidxPre] = await c.query('SELECT n FROM noidx ORDER BY n');
                  await c.end();
                  console.log(JSON.stringify({{slotsPre, noidxPre}}));
                }})();
                """
            )
        )
        srv.send_signal(signal.SIGKILL)
        srv.wait()

        srv = start_srv(port, d)
        actual = json.loads(
            run_node(
                f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c = await mysql.createConnection({{host:'127.0.0.1', port:{port}, user:'root', password:'{PW}', database:'sdb'}});
                  const [slotsPost] = await c.query('SELECT id, tag FROM slots ORDER BY id');
                  const [noidxPost] = await c.query('SELECT n FROM noidx ORDER BY n');
                  await c.end();
                  console.log(JSON.stringify({{slotsPost, noidxPost}}));
                }})();
                """
            )
        )
        assert actual["slotsPost"] == expected["slotsPre"], f"WAL slot order mismatch! pre={len(expected['slotsPre'])} post={len(actual['slotsPost'])}"
        assert actual["noidxPost"] == expected["noidxPre"], f"TRUNCATE/insert WAL mismatch! pre={expected['noidxPre']} post={actual['noidxPost']}"
        print(f"[PASS] review regressions: SET left-to-right + ordered slot publish ({len(actual['slotsPost'])} rows) + no-index TRUNCATE ({len(actual['noidxPost'])} rows)")
    finally:
        try:
            srv.kill()
            srv.wait()
        except Exception:
            pass
        shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    for i in range(4):
        test_rlimit_fsize_autocommit_and_recovery(i, 3350 + i)
    test_ddl_explicit_tx_and_concurrent_batch_failures(3355)
    test_review_regressions_ordered_publish_and_set_vars(3356)
    print("ALL WAL FAILURE ATOMICITY REGRESSION CHECKS PASSED!")
