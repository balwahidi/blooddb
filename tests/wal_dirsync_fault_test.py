#!/usr/bin/env python3
"""
Live fail-closed regression for initial WAL parent-directory fsync durability.

Uses strace fault injection so the first fsync of the WAL parent directory fails
with EIO, then verifies:
  * first CREATE TABLE / INSERT is rejected with errno 1021,
  * no live schema/row mutation is visible after the failed commit,
  * retry succeeds once directory fsync succeeds,
  * no WAL bytes are written before the successful parent-directory fsync,
  * SIGKILL/restart recovers only the acknowledged retry commit.
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time

REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.environ.get("BLOODDB_BIN", os.path.join(REPO_DIR, "blooddb"))
PW = os.environ.get("BLOODDB_TEST_PASSWORD", "wal-dirsync-pw")
NODE_ENV = dict(os.environ)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def run_node(js: str) -> str:
    return subprocess.check_output(["node", "-e", js], env=NODE_ENV, text=True).strip()


def wait_ready(proc: subprocess.Popen, port: int, what: str) -> None:
    deadline = time.time() + 6.0
    while time.time() < deadline:
        if proc.poll() is not None:
            err = ""
            try:
                err = proc.stderr.read()
            except Exception:
                pass
            raise RuntimeError(f"{what} exited early: {err}")
        try:
            run_node(
                "const m=require('mysql2/promise');"
                f"(async()=>{{const c=await m.createConnection({{host:'127.0.0.1',port:{port},user:'root',password:'{PW}'}});await c.end();}})();"
            )
            return
        except subprocess.CalledProcessError:
            time.sleep(0.05)
    raise RuntimeError(f"{what} did not become ready")


def start_plain(port: int, data_dir: str) -> subprocess.Popen:
    env = dict(os.environ, BLOODDB_PASSWORD=PW)
    proc = subprocess.Popen(
        [BIN, "--port", str(port), "--data", data_dir, "--db", "audit", "--workers", "4"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    wait_ready(proc, port, "plain server")
    return proc


def start_injected(port: int, data_dir: str, trace_path: str) -> subprocess.Popen:
    env = dict(os.environ, BLOODDB_PASSWORD=PW)
    cmd = [
        "strace", "-f", "-tt", "-y", "-o", trace_path,
        "-e", "trace=openat,write,writev,fsync,fdatasync,close,rename,renameat",
        "-e", "inject=fsync:error=EIO:when=1",
        BIN, "--port", str(port), "--data", data_dir, "--db", "audit", "--workers", "4",
    ]
    proc = subprocess.Popen(
        cmd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    wait_ready(proc, port, "injected server")
    return proc


def stop_proc(proc: subprocess.Popen) -> None:
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass


def assert_dirsync_order(trace_path: str, data_dir: str, label: str) -> None:
    lines = open(trace_path, encoding="utf-8", errors="replace").read().splitlines()
    dir_tag = f"<{data_dir}>"
    wal_tag = f"{data_dir}/wal.bdb"
    fsyncs = [l for l in lines if "fsync(" in l or "fdatasync(" in l]
    injected = [l for l in fsyncs if dir_tag in l and "INJECTED" in l and "EIO" in l]
    assert injected, f"{label}: missing injected parent-directory fsync failure; fsyncs={fsyncs[:8]}"

    inj_ix = next(i for i, l in enumerate(lines) if "fsync(" in l and dir_tag in l and "INJECTED" in l)
    ok_ix = None
    for i in range(inj_ix + 1, len(lines)):
        if "fsync(" in lines[i] and dir_tag in lines[i] and "= 0" in lines[i]:
            ok_ix = i
            break
    assert ok_ix is not None, f"{label}: parent-directory fsync never succeeded after injected failure"
    wal_write_ix = None
    for i, l in enumerate(lines):
        if "write(" in l and wal_tag in l:
            wal_write_ix = i
            break
    assert wal_write_ix is None or wal_write_ix > ok_ix, (
        f"{label}: WAL bytes were written before successful parent-directory fsync\n"
        f"ok={lines[ok_ix]}\nwrite={lines[wal_write_ix]}"
    )
    print(f"[PASS] {label}: injected dir fsync EIO, retry dir fsync succeeded before first WAL write")


def main() -> None:
    if shutil.which("strace") is None:
        raise RuntimeError("strace is required for this fault-injection test")
    data_dir = tempfile.mkdtemp(prefix="blooddb-waldir-fault-")
    port_a = free_port()
    port_b = free_port()
    port_c = free_port()
    trace_a = os.path.join(data_dir, "phase-a.strace")
    trace_b = os.path.join(data_dir, "phase-b.strace")
    try:
        # Phase A: initial wal.bdb creation. The first parent-directory fsync fails,
        # so CREATE TABLE must fail closed with errno 1021 and leave no live schema.
        srv = start_injected(port_a, data_dir, trace_a)
        try:
            res = json.loads(run_node(f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c = await mysql.createConnection({{host:'127.0.0.1', port:{port_a}, user:'root', password:'{PW}', database:'audit'}});
                  let createErr = null;
                  try {{ await c.query('CREATE TABLE t (id INT PRIMARY KEY, v INT)'); }}
                  catch (e) {{ createErr = e.errno; }}
                  const [tables] = await c.query('SHOW TABLES');
                  let retryOk = false;
                  try {{ await c.query('CREATE TABLE t (id INT PRIMARY KEY, v INT)'); retryOk = true; }} catch (e) {{}}
                  await c.end();
                  console.log(JSON.stringify({{createErr, tableCount: tables.length, retryOk}}));
                }})();
            """))
            assert res["createErr"] == 1021, f"expected CREATE errno 1021: {res}"
            assert res["tableCount"] == 0, f"failed CREATE mutated live schema: {res}"
            assert res["retryOk"], f"CREATE retry did not recover cleanly: {res}"
            print(f"[PASS] initial-create fault: first CREATE errno=1021, tableCount=0, retryCreate=ok ({res})")
        finally:
            stop_proc(srv)
        assert_dirsync_order(trace_a, data_dir, "initial-create syscall ordering")

        # Phase B: restart against an existing wal.bdb. The flusher must still
        # revalidate parent-directory durability before acknowledging the first DML
        # commit in the new process. First insert fails 1021 with zero live rows;
        # retry succeeds and is the only row visible.
        srv = start_injected(port_b, data_dir, trace_b)
        try:
            res = json.loads(run_node(f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c = await mysql.createConnection({{host:'127.0.0.1', port:{port_b}, user:'root', password:'{PW}', database:'audit'}});
                  let insertErr = null;
                  try {{ await c.query('INSERT INTO t VALUES (1, 10)'); }}
                  catch (e) {{ insertErr = e.errno; }}
                  const [[beforeRow]] = await c.query('SELECT COUNT(*) AS c FROM t');
                  let retryOk = false;
                  try {{ await c.query('INSERT INTO t VALUES (1, 10)'); retryOk = true; }} catch (e) {{}}
                  const [[afterRow]] = await c.query('SELECT COUNT(*) AS c, SUM(v) AS s FROM t');
                  await c.end();
                  console.log(JSON.stringify({{insertErr, before: Number(beforeRow.c), retryOk, after: Number(afterRow.c), sum: Number(afterRow.s)}}));
                }})();
            """))
            assert res["insertErr"] == 1021, f"expected INSERT errno 1021: {res}"
            assert res["before"] == 0, f"failed INSERT mutated live rows: {res}"
            assert res["retryOk"] and res["after"] == 1 and res["sum"] == 10, f"retry INSERT mismatch: {res}"
            print(f"[PASS] existing-WAL fault: first INSERT errno=1021, liveRowsAfterFailure=0, retryRows=1 ({res})")
        finally:
            stop_proc(srv)
        assert_dirsync_order(trace_b, data_dir, "existing-WAL syscall ordering")

        # Clean restart: exactly the acknowledged retry commit is recovered.
        srv = start_plain(port_c, data_dir)
        try:
            rows = json.loads(run_node(f"""
                const mysql = require('mysql2/promise');
                (async () => {{
                  const c = await mysql.createConnection({{host:'127.0.0.1', port:{port_c}, user:'root', password:'{PW}', database:'audit'}});
                  const [rows] = await c.query('SELECT id, v FROM t ORDER BY id');
                  await c.end();
                  console.log(JSON.stringify(rows));
                }})();
            """))
            assert rows == [{"id": 1, "v": 10}], f"restart recovery mismatch: {rows}"
            print(f"[PASS] restart recovery after fault+retry: rows={rows}")
        finally:
            stop_proc(srv)
    finally:
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
