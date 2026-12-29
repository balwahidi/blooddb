#!/usr/bin/env python3
"""BloodDB wire/auth security & robustness suite: malformed/oversized packets,
fuzz garbage, auth hardening, idle timeout, connection survival.
Requires a running server started by this script (owns its own instance)."""
import socket, struct, subprocess, os, sys, time, shutil

BIN = os.environ.get("BLOODDB_BIN", "/home/ubuntu/repos/blooddb-pr/blooddb")
PORT = int(os.environ.get("BLOODDB_PORT", "3398"))
DATA = "/tmp/blooddb-sec-test"
PW = "sec-test-pw"
passed = failed = 0

def chk(name, cond):
    global passed, failed
    if cond: passed += 1
    else:
        failed += 1
        print(f"FAIL: {name}")

def pkt(payload, seq=0):
    return struct.pack("<I", len(payload))[:3] + bytes([seq]) + payload

def raw_connect():
    s = socket.create_connection(("127.0.0.1", PORT), timeout=5)
    return s

def read_packet(s):
    hdr = b""
    while len(hdr) < 4:
        c = s.recv(4 - len(hdr))
        if not c: raise ConnectionError("closed")
        hdr += c
    ln = hdr[0] | (hdr[1] << 8) | (hdr[2] << 16)
    body = b""
    while len(body) < ln:
        c = s.recv(ln - len(body))
        if not c: raise ConnectionError("closed")
        body += c
    return hdr[3], body

def mysql_native_token(password, scramble):
    import hashlib
    s1 = hashlib.sha1(password.encode()).digest()
    s2 = hashlib.sha1(s1).digest()
    s3 = hashlib.sha1(scramble + s2).digest()
    return bytes(a ^ b for a, b in zip(s1, s3))

def auth_conn(user="root", pw=PW, db=""):
    """full valid handshake+auth; returns socket or raises"""
    s = raw_connect()
    seq, hs = read_packet(s)
    # scramble at fixed offsets: bytes 8+ in handshake — parse: protocol ver, server version nul, conn id 4, scramble 8, filler, caps 2 ...
    pos = hs.index(b"\x00", 0) + 1  # skip protocol? — simpler: scramble parts at known layout
    # handshake: [0]=proto, then server-version null-terminated, 4 conn, 8 scramble1, 1 filler, 2 caps...
    p = 1
    while hs[p] != 0: p += 1
    p += 1 + 4  # skip nul + connid
    scr1 = hs[p:p+8]; p += 8 + 1 + 2 + 1 + 2 + 2 + 1 + 10
    scr2 = hs[p:p+12]
    scramble = (scr1 + scr2)[:20]
    token = mysql_native_token(pw, scramble)
    user_b = user.encode() + b"\x00"
    caps = 0x00000200 | 0x00008000  # PROTOCOL_41 + SECURE_CONNECTION
    if db: caps |= 0x00000008
    body = struct.pack("<I", caps) + struct.pack("<I", 16777216) + bytes([45]) + b"\x00" * 23
    body += user_b + bytes([len(token)]) + token
    if db: body += db.encode() + b"\x00"
    s.sendall(pkt(body, 1))
    seq, resp = read_packet(s)
    if resp[0] == 0xFF:
        s.close()
        raise PermissionError(f"auth refused: {resp[3:].decode(errors='replace')[:80]}")
    return s

def query(s, sql):
    s.sendall(pkt(b"\x03" + sql.encode(), 0))
    # read until EOF/OK-ish final packet; simplistic: read first packet
    seq, resp = read_packet(s)
    return resp

shutil.rmtree(DATA, ignore_errors=True)
os.makedirs(DATA, exist_ok=True)
env = dict(os.environ, BLOODDB_PASSWORD=PW)
srv = subprocess.Popen([BIN, "--port", str(PORT), "--data", DATA, "--db", "secdb",
                        "--wait-timeout", "3", "--max-packet", "1048576"],
                       env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.5)
try:
    # 1. valid auth + query baseline
    s = auth_conn()
    r = query(s, "SELECT 1")
    chk("valid auth + query works", r[0] == 0x01 or r[0] == 0x00 or len(r) > 0)
    s.close()

    # 2. wrong password rejected with 1045
    try:
        auth_conn(pw="wrongpw")
        chk("wrong password rejected", False)
    except PermissionError:
        chk("wrong password rejected", True)
    except Exception:
        chk("wrong password rejected", False)

    # 3. wrong user rejected
    try:
        auth_conn(user="nobody")
        chk("wrong user rejected", False)
    except PermissionError:
        chk("wrong user rejected", True)
    except Exception:
        chk("wrong user rejected", False)

    # 4. garbage instead of handshake response — server closes, stays alive
    s = raw_connect()
    read_packet(s)
    s.sendall(pkt(os.urandom(40), 1))
    time.sleep(0.3)
    try:
        s.sendall(pkt(os.urandom(10), 2))
        s.recv(100)
    except Exception:
        pass
    s.close()
    s2 = auth_conn()
    chk("server healthy after garbage handshake", True)
    s2.close()

    # 5. truncated packet then close — no crash
    s = raw_connect()
    read_packet(s)
    s.sendall(struct.pack("<I", 5000)[:3] + bytes([1]) + b"\x03SELECT")  # declares 5000, sends 8
    s.close()
    time.sleep(0.3)
    s2 = auth_conn(); chk("server healthy after truncated packet", True); s2.close()

    # 6. oversized frame declared (> max_packet 1MiB) — server must close conn, stay alive
    s = auth_conn()
    big_declared = struct.pack("<I", 2 * 1024 * 1024)[:3] + bytes([0]) + b"\x03" + b"x" * 100
    s.sendall(big_declared)
    time.sleep(0.5)
    s.close()
    s2 = auth_conn()
    r = query(s2, "SELECT 1")
    chk("server healthy after oversized frame", len(r) > 0)
    s2.close()

    # 7. fuzz: random bytes at protocol level post-auth, server survives (50 rounds)
    s = auth_conn()
    for i in range(50):
        try:
            s.sendall(pkt(os.urandom(1 + i % 64), 0))
        except Exception:
            break
    time.sleep(0.5)
    try: s.close()
    except Exception: pass
    s2 = auth_conn()
    chk("server healthy after post-auth fuzz x50", True)
    s2.close()

    # 8. fuzz garbage SQL text — parser must not crash
    s2 = auth_conn()
    ok = True
    for i in range(30):
        try:
            noise = "".join(chr(32 + (i * 37 + j * 11) % 90) for j in range(200))
            query(s2, noise)
        except Exception:
            ok = False
            break
    chk("server healthy after SQL noise x30", ok)
    s2.close()

    # 9. rapid-fire failed auth attempts (20x) — no resource exhaustion
    fails = 0
    for i in range(20):
        try:
            auth_conn(pw="brute")
        except PermissionError:
            fails += 1
        except Exception:
            pass
    chk("20 brute-force attempts all rejected", fails == 20)
    s2 = auth_conn(); chk("server healthy after brute force", True); s2.close()

    # 10. idle timeout: wait-timeout=3s — connection closed by server after idle
    s = auth_conn()
    time.sleep(4.5)
    alive = True
    try:
        s.sendall(pkt(b"\x03SELECT 1", 0))
        s.settimeout(2)
        r = s.recv(100)
        if len(r) == 0: alive = False
    except Exception:
        alive = False
    chk("idle connection reaped after wait-timeout", not alive)
    s.close()
    s2 = auth_conn(); chk("server healthy after idle reap", True); s2.close()

    # 11. slow handshake within deadline succeeds partially then dies at 5s — just verify server fine
    s = raw_connect()
    read_packet(s)
    time.sleep(6)  # beyond 5s auth deadline without sending response
    dead = False
    try:
        s.sendall(pkt(b"\x00" * 40, 1))
        s.settimeout(2)
        if len(s.recv(100)) == 0: dead = True
    except Exception:
        dead = True
    chk("slow handshake reaped at auth deadline", dead)
    s.close()
    s2 = auth_conn(); chk("server healthy after slow-handshake reap", True)
    r = query(s2, "SELECT 42")
    chk("final query works", len(r) > 0)
    s2.close()

    # 12. server process still running
    chk("server process alive at end", srv.poll() is None)
finally:
    srv.kill()
print(f"security: {passed} pass {failed} fail")
sys.exit(1 if failed else 0)
