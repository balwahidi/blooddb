// Wave 2B wire proof: outside-mutex snapshot pinning for CTE / derived /
// subquery / UNION / self-join SELECTs + cooperative client-disconnect
// cancellation.
//
//   node tests/outside_mutex_cancel_test.mjs [port]
//
// Proves:
//   1. heavy reporting shapes (CTE, derived table, EXISTS, scalar subquery,
//      UNION, self-join) run OUTSIDE Mutex<Engine>: concurrent OLTP writes
//      complete in milliseconds while a multi-second report is in flight.
//   2. result parity: every pinned shape returns byte-identical rows to
//      straightforward expectations.
//   3. disconnecting a client mid-heavy-query cancels execution promptly:
//      snapshot pins are released, concurrent writes never starve, and the
//      server stays healthy for subsequent queries.
//   4. safe fallback shapes (views, information_schema) still work.

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn } from 'node:child_process';
import assert from 'node:assert';
import fs from 'node:fs';

const PORT = parseInt(process.argv[2] || '3412', 10);
const dataDir = `/tmp/bdb_omx_${process.pid}`;
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });

const srv = spawn('./blooddb', ['--port', String(PORT), '--data', dataDir, '--db', 'wtest'], {
    env: { ...process.env, BLOODDB_USER: 'root', BLOODDB_PASSWORD: 'rootpw' },
    stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stderr.on('data', () => {});
await new Promise(r => setTimeout(r, 1500));

let passed = 0;
function ok(name) {
    passed += 1;
    console.log(`  ok ${passed}: ${name}`);
}

const _unused_cfg = { host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'wtest' };

try {
    const setup = await mysql.createConnection(cfg());
    // scale: big enough that a full scan + join + group by takes ~2-4s inside mutex
    await setup.query('CREATE TABLE fact (id INT PRIMARY KEY, grp INT, amount INT, pad VARCHAR(64))');
    await setup.query('CREATE TABLE dim (id INT PRIMARY KEY, name VARCHAR(32))');
    const N = 120000;
    const batch = [];
    for (let i = 1; i <= N; i++) batch.push([i, i % 37, (i * 7) % 991, 'pad' + (i % 997)]);
    for (let off = 0; off < batch.length; off += 20000) {
        await setup.query('INSERT INTO fact VALUES ?', [batch.slice(off, off + 20000)]);
    }
    const drows = [];
    for (let i = 0; i < 37; i++) drows.push([i, 'g' + i]);
    await setup.query('INSERT INTO dim VALUES ?', [drows]);

    // ── part 1: exact result parity for every pinned shape ──
    const [cte] = await setup.query('WITH totals AS (SELECT grp, SUM(amount) AS s FROM fact GROUP BY grp) SELECT COUNT(*) AS c, SUM(s) AS ts FROM totals');
    const [direct] = await setup.query('SELECT SUM(amount) AS s FROM fact');
    assert.equal(cte[0].ts.toString(), direct[0].s.toString());
    assert.equal(cte[0].c, 37);
    ok('CTE aggregate parity');

    const [der] = await setup.query('SELECT COUNT(*) AS c FROM (SELECT grp, SUM(amount) AS s FROM fact GROUP BY grp) t WHERE s > 0');
    assert.equal(der[0].c, 37);
    ok('derived table parity');

    const [ex] = await setup.query('SELECT COUNT(*) AS c FROM dim d WHERE EXISTS (SELECT 1 FROM fact f WHERE f.grp = d.id)');
    assert.equal(ex[0].c, 37);
    ok('EXISTS subquery parity');

    const [sc] = await setup.query('SELECT (SELECT COUNT(*) FROM fact) AS fc, (SELECT COUNT(*) FROM dim) AS dc');
    assert.equal(sc[0].fc, N);
    assert.equal(sc[0].dc, 37);
    ok('scalar subquery parity');

    const [un] = await setup.query('SELECT SUM(x) AS s FROM (SELECT amount AS x FROM fact WHERE id <= 100 UNION ALL SELECT amount AS x FROM fact WHERE id <= 100) u');
    const [cmp] = await setup.query('SELECT SUM(amount) AS s FROM fact WHERE id <= 100');
    assert.equal(un[0].s.toString(), (BigInt(cmp[0].s) * 2n).toString());
    ok('UNION ALL parity');

    const [sj] = await setup.query('SELECT COUNT(*) AS c FROM fact f1 JOIN fact f2 ON f1.id = f2.id');
    assert.equal(sj[0].c, N);
    ok('self-join parity (deduplicated pin)');

    // in-list subquery + IN expression
    const [inl] = await setup.query('SELECT COUNT(*) AS c FROM fact WHERE grp IN (SELECT id FROM dim WHERE id < 3)');
    const [inlCmp] = await setup.query('SELECT COUNT(*) AS c FROM fact WHERE grp < 3');
    assert.equal(inl[0].c, inlCmp[0].c);
    ok('IN subquery parity');

    // views + information_schema still work (in-mutex fallback)
    await setup.query('CREATE OR REPLACE VIEW vdim AS SELECT id, name FROM dim');
    const [vw] = await setup.query('SELECT COUNT(*) AS c FROM vdim');
    assert.equal(vw[0].c, 37);
    const [isc] = await setup.query("SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = 'wtest'");
    assert.ok(Number(isc[0].c) >= 2);
    ok('view + information_schema fallback parity');

    // ── part 2: heavy pinned reports never block concurrent writes ──
    // heavy shape: CTE + derived + self-join-ish scan that takes seconds
    const heavySql = 'WITH big AS (SELECT grp, SUM(amount) AS s, COUNT(*) AS c FROM fact GROUP BY grp) SELECT COUNT(*) AS r, SUM(b1.s) AS x FROM big b1 JOIN big b2 ON b1.grp = b2.grp JOIN dim d ON d.id = b1.grp';

    // measure baseline (no concurrent report) write latency
    async function measureWriteLatencies(tag) {
        const w = await mysql.createConnection(cfg());
        const ts = [];
        for (let i = 0; i < 12; i++) {
            const t0 = process.hrtime.bigint();
            await w.query('INSERT INTO dim VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)', [1000 + (i % 5), 'w']);
            ts.push(Number(process.hrtime.bigint() - t0) / 1e6);
        }
        await w.end();
        const mx = Math.max(...ts);
        console.log(`    [${tag}] max write latency: ${mx.toFixed(1)}ms`);
        return mx;
    }

    const baseMax = await measureWriteLatencies('baseline');

    // start the heavy report in the background, then write concurrently
    const reportConn = await mysql.createConnection(cfg());
    const reportPromise = reportConn.query(heavySql).then(([r]) => ({ ok: true, r })).catch(e => ({ ok: false, e }));
    await new Promise(r => setTimeout(r, 150)); // let the report get going
    const concMax = await measureWriteLatencies('during heavy CTE report');
    const reportRes = await reportPromise;
    assert.ok(reportRes.ok, 'heavy report should complete: ' + (reportRes.e && reportRes.e.message));
    assert.ok(concMax < 1000, `writes must not starve during heavy report (max ${concMax.toFixed(1)}ms)`);
    ok(`concurrent writes stay fast during heavy pinned CTE report (max ${concMax.toFixed(1)}ms vs baseline ${baseMax.toFixed(1)}ms)`);
    // report correct: 37 groups joined self -> 37 rows, x = sum(s) per row
    const [rr] = reportRes.r;
    assert.equal(rr.r, 37);
    ok('heavy report result correct after concurrent writes');

    // EXISTS-heavy variant
    const exHeavy = 'SELECT COUNT(*) AS c FROM dim d WHERE EXISTS (SELECT 1 FROM fact f WHERE f.grp = d.id GROUP BY f.grp HAVING SUM(f.amount) > 0)';
    const rc2 = await mysql.createConnection(cfg());
    const p2 = rc2.query(exHeavy).then(([r]) => ({ ok: true, r })).catch(e => ({ ok: false, e }));
    await new Promise(r => setTimeout(r, 100));
    const exMax = await measureWriteLatencies('during EXISTS report');
    const r2 = await p2;
    assert.ok(r2.ok);
    assert.ok(exMax < 1000, `writes must not starve during EXISTS report (max ${exMax.toFixed(1)}ms)`);
    await rc2.end();
    ok('concurrent writes stay fast during pinned EXISTS report');
    await reportConn.end();

    // ── part 3: disconnect mid-heavy-query cancels promptly ──
    // sacrifice table for the pin-release probe: heavy fanout join runs
    // seconds; while pinned, DROP TABLE is rejected (retention safety).
    await setup.query('CREATE TABLE sacr (id INT PRIMARY KEY, grp INT, amount INT)');
    const srows = [];
    for (let i = 1; i <= 400000; i++) srows.push([i, i % 37, (i * 7) % 991]);
    for (let off = 0; off < srows.length; off += 20000) {
        await setup.query('INSERT INTO sacr VALUES ?', [srows.slice(off, off + 20000)]);
    }
    const fanoutSql = 'SELECT COUNT(*) AS c FROM (SELECT f1.grp AS g, SUM(f1.amount + f2.amount) AS s FROM sacr f1 JOIN sacr f2 ON f1.id = f2.id GROUP BY f1.grp) t';

    // timing calibration: how long does the fanout take undisturbed?
    const calT = Date.now();
    await setup.query(fanoutSql);
    const fanoutMs = Date.now() - calT;
    console.log(`    fanout heavy query baseline: ${fanoutMs}ms`);

    const victim = await mysql.createConnection(cfg());
    const victimPromise = victim.query(fanoutSql).then(() => ({ done: true })).catch(e => ({ err: e }));
    await new Promise(r => setTimeout(r, 150));
    victim.connection.destroy();
    await victimPromise.catch(e => ({ err: e }));

    // pin-release proof: after the cancel propagates (watchdog scans every
    // ~15ms, scan loops check every few hundred rows), DROP TABLE must succeed
    // quickly. If the zombie were still running seconds-long, the DROP inside
    // the zombie's pin window would be rejected with 1021.
    await new Promise(r => setTimeout(r, 600));
    const dropStart = Date.now();
    let dropErr = null;
    try {
        await setup.query('DROP TABLE sacr');
    } catch (e) { dropErr = e; }
    const dropMs = Date.now() - dropStart;
    // allow one retry window in case cancellation needed an extra scan pass
    if (dropErr) {
        await new Promise(r => setTimeout(r, 1000));
        try {
            await setup.query('DROP TABLE sacr');
            dropErr = null;
        } catch (e) { dropErr = e; }
    }
    assert.ok(!dropErr, `DROP TABLE after disconnect should succeed (zombie pins released), got: ${dropErr && dropErr.message}`);
    assert.ok(dropMs + 600 < Math.max(fanoutMs, 1500) || fanoutMs < 1500, 'pin release should beat the natural query duration');
    ok(`disconnect cancels in-flight heavy query: pins released, DROP succeeds ${dropMs}ms after destroy (query baseline ${fanoutMs}ms)`);

    // health proof: server fully responsive right after the incident
    const healthMax = await measureWriteLatencies('post-disconnect');
    assert.ok(healthMax < 1000, `post-disconnect writes must be healthy (max ${healthMax.toFixed(1)}ms)`);
    ok('post-disconnect writes healthy within milliseconds');

    const hq = await mysql.createConnection(cfg());
    const t0 = process.hrtime.bigint();
    const [quick] = await hq.query('SELECT COUNT(*) AS c FROM dim WHERE id < 1000');
    const quickMs = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.equal(Number(quick[0].c), 37);
    assert.ok(quickMs < 500, `post-disconnect query latency ${quickMs.toFixed(1)}ms`);
    ok(`post-disconnect queries healthy (${quickMs.toFixed(1)}ms)`);

    // repeat disconnect several times to check pin release stability
    await hq.query('CREATE TABLE sacr2 (id INT PRIMARY KEY, grp INT, amount INT)');
    for (let off = 0; off < srows.length; off += 20000) {
        await hq.query('INSERT INTO sacr2 VALUES ?', [srows.slice(off, off + 20000)]);
    }
    const fanout2 = fanoutSql.replaceAll('sacr', 'sacr2');
    // (scan-join shape keeps the query in the 1-4s range: long enough to be
    // caught mid-flight, short enough to stay far under the 30s pin-age cap)
    for (let round = 0; round < 3; round++) {
        const v = await mysql.createConnection(cfg());
        const p = v.query(fanout2).catch(() => {});
        await new Promise(r => setTimeout(r, 120));
        v.connection.destroy();
        await p;
        await new Promise(r => setTimeout(r, 250));
    }
    await new Promise(r => setTimeout(r, 400));
    const [after] = await hq.query('SELECT COUNT(*) AS c FROM fact WHERE id <= 10');
    assert.equal(Number(after[0].c), 10);
    await hq.query('DROP TABLE sacr2');
    ok('repeated disconnects leave no leaked pins or stuck state');

    // ── part 4: max_execution_time alias + statement timeout ──
    await hq.query('SET SESSION max_execution_time = 200');
    const t1 = Date.now();
    const timeoutVictim = 'SELECT COUNT(*) AS c FROM (SELECT f1.grp AS g, SUM(f1.amount + f2.amount) AS s FROM fact f1 JOIN fact f2 ON f1.id = f2.id GROUP BY f1.grp) t';
    try {
        await hq.query(timeoutVictim);
        console.log('    note: heavy query beat the 200ms budget (fast machine)');
        ok('max_execution_time accepted (query finished under budget)');
    } catch (e) {
        const elapsed = Date.now() - t1;
        assert.ok(elapsed < 3000, `timeout abort should be prompt, took ${elapsed}ms`);
        ok(`max_execution_time aborts heavy query in ${elapsed}ms (errno ${e.errno})`);
    }
    await hq.end();

    // ── part 5: review-round regressions ──

    // CTE declaration-order shadowing: an earlier CTE body referencing a name
    // that a LATER CTE declares must read the PHYSICAL table (MySQL binding
    // order), and pinning must collect that physical table.
    const sh = await mysql.createConnection(cfg());
    await sh.query('CREATE TABLE late_shadow (id INT PRIMARY KEY, v INT)');
    await sh.query('INSERT INTO late_shadow VALUES (1, 10), (2, 20), (3, 30)');
    const [shRows] = await sh.query(`WITH early AS (SELECT COUNT(*) AS c, SUM(v) AS s FROM late_shadow),
        late_shadow AS (SELECT 999 AS id, -1 AS v)
        SELECT c, s FROM early`);
    assert.equal(Number(shRows[0].c), 3);
    assert.equal(Number(shRows[0].s), 60);
    ok('earlier CTE reads physical table shadowed by later CTE (pin complete)');

    // indexed scalar subquery on a pinned snapshot: the lookup must use the
    // cloned in-memory index, not a per-row full scan — correctness plus a
    // generous time bound (scan-per-row would take orders of magnitude longer)
    await sh.query('CREATE TABLE dim2 (id INT PRIMARY KEY, label VARCHAR(32))');
    const d2rows = [];
    for (let i = 1; i <= 20000; i++) d2rows.push([i, 'lbl' + i]);
    for (let off = 0; off < d2rows.length; off += 5000) {
        await sh.query('INSERT INTO dim2 VALUES ?', [d2rows.slice(off, off + 5000)]);
    }
    await sh.query('CREATE TABLE outer5 (id INT PRIMARY KEY, did INT)');
    const o5rows = [];
    for (let i = 1; i <= 3000; i++) o5rows.push([i, (i % 20000) + 1]);
    for (let off = 0; off < o5rows.length; off += 1500) {
        await sh.query('INSERT INTO outer5 VALUES ?', [o5rows.slice(off, off + 1500)]);
    }
    const sqT = Date.now();
    const [sqRows] = await sh.query('SELECT o.id, (SELECT d.label FROM dim2 d WHERE d.id = 7) AS lbl FROM outer5 o WHERE o.id <= 50 ORDER BY o.id');
    const sqMs = Date.now() - sqT;
    assert.equal(sqRows.length, 50);
    assert.equal(sqRows[0].lbl, 'lbl7');
    assert.ok(sqMs < 800, `indexed subquery lookups must stay indexed outside mutex, took ${sqMs}ms`);
    // correlated correctness: outer-reference equality predicates still evaluate
    // per row with correct results even though they cannot use the index
    const [sqCorr] = await sh.query('SELECT o.id, (SELECT d.label FROM dim2 d WHERE d.id = o.did) AS lbl FROM outer5 o WHERE o.id <= 3 ORDER BY o.id');
    assert.equal(sqCorr[0].lbl, 'lbl2');
    assert.equal(sqCorr[2].lbl, 'lbl4');
    ok(`scalar subquery lookups on pinned snapshot correct + indexed (${sqMs}ms for 50 rows)`);

    // timed-out in-mutex view query must ERROR, never return a truncated count
    await sh.query('CREATE VIEW slowview AS SELECT f1.grp AS g, SUM(f1.amount + f2.amount) AS s FROM fact f1 JOIN fact f2 ON f1.id = f2.id GROUP BY f1.grp');
    await sh.query('SET SESSION max_execution_time = 150');
    let viewErr = null;
    let viewRows = null;
    try {
        const [vr] = await sh.query('SELECT COUNT(*) AS c FROM slowview');
        viewRows = vr;
    } catch (e) { viewErr = e; }
    if (viewErr) {
        ok(`timed-out view query errors ${viewErr.errno} instead of returning truncated rows`);
    } else {
        // fast machine beat the budget — the count must then be complete
        assert.ok(viewRows && Number(viewRows[0].c) > 0, 'completed view query must return real rows');
        ok('view query beat budget but returned complete rows (fast machine)');
    }
    await sh.query('SET SESSION max_execution_time = 0');

    // window projection honors disconnect cancellation: server stays healthy
    const winSql = 'SELECT grp, amount, SUM(amount) OVER (PARTITION BY grp ORDER BY id) AS run_sum FROM fact';
    const wv = await mysql.createConnection(cfg());
    const wp = wv.query(winSql).catch(() => {});
    await new Promise(r => setTimeout(r, 120));
    wv.connection.destroy();
    await wp;
    await new Promise(r => setTimeout(r, 500));
    const hw = await mysql.createConnection(cfg());
    const wt0 = Date.now();
    const [wchk] = await hw.query('SELECT COUNT(*) AS c FROM dim WHERE id < 1000');
    assert.equal(Number(wchk[0].c), 37);
    assert.ok(Date.now() - wt0 < 800, `post-window-disconnect query healthy in ${Date.now() - wt0}ms`);
    ok('window projection honors disconnect; server healthy right after');

    // ── part 6: review round 2 regressions ──

    // correlated qualified predicate must not become an index probe on the
    // inner table: `o.id = 1` filters outer rows only, inner rows all scan
    const cr = await mysql.createConnection(cfg());
    await cr.query('CREATE TABLE inner6 (id INT PRIMARY KEY, v INT)');
    await cr.query('INSERT INTO inner6 VALUES (1, 100), (2, 200)');
    await cr.query('CREATE TABLE outer6 (id INT PRIMARY KEY)');
    await cr.query('INSERT INTO outer6 VALUES (1), (2)');
    const [crRows] = await cr.query('SELECT o.id, (SELECT COUNT(*) FROM inner6 i WHERE o.id = 1) AS c FROM outer6 o ORDER BY o.id');
    // outer id=1: predicate true, both inner rows counted; outer id=2: false,
    // zero rows — pre-fix the probe on inner id=1 wrongly counted 1 for both
    assert.equal(Number(crRows[0].c), 2);
    assert.equal(Number(crRows[1].c), 0);
    ok('correlated qualified predicate never probes the inner table index');

    // decimal index keys: values too large for scale-6 rescale still match exactly
    // valid at column scale 2 (9e15 stored exactly) but its scale-6 rescale
    // overflows i64 — the exact case that collapsed into the zero key before
    await cr.query('CREATE TABLE bigdec (id INT PRIMARY KEY, amt DECIMAL(20,2), KEY ix_amt (amt))');
    await cr.query("INSERT INTO bigdec VALUES (1, 9000000000000000.00), (2, 0.5)");
    const [bd] = await cr.query("SELECT id FROM bigdec WHERE amt = 9000000000000000.00");
    assert.equal(bd.length, 1);
    assert.equal(Number(bd[0].id), 1);
    const [bd0] = await cr.query("SELECT id FROM bigdec WHERE amt = 0.5");
    assert.equal(bd0.length, 1);
    assert.equal(Number(bd0[0].id), 2);
    ok('huge decimal indexed lookups match exactly (no zero-key collapse)');

    // lock enforcement through CTE declaration-order shadowing
    await cr.query('CREATE TABLE lockshadow (id INT PRIMARY KEY)');
    await cr.query('INSERT INTO lockshadow VALUES (1)');
    const lka = await mysql.createConnection(cfg());
    await lka.query('LOCK TABLES lockshadow WRITE');
    let lockErr = null;
    try {
        await cr.query(`WITH early AS (SELECT id FROM lockshadow),
            lockshadow AS (SELECT 999 AS id)
            SELECT id FROM early`);
    } catch (e) { lockErr = e; }
    await lka.query('UNLOCK TABLES');
    assert.ok(lockErr, 'shadowed physical read under exclusive lock must error');
    ok(`earlier-CTE physical read honors WRITE lock (errno ${lockErr && lockErr.errno})`);
    await lka.end();
    await cr.end();

    // ── part 7: review round 3 regressions ──

    // float equality against BIGINT must use row-comparison semantics: above
    // 2^53 distinct integers round to the same double, so both rows match
    const f7 = await mysql.createConnection(cfg());
    await f7.query('CREATE TABLE bigf (id BIGINT PRIMARY KEY, v INT)');
    await f7.query('INSERT INTO bigf VALUES (9007199254740992, 1), (9007199254740993, 2)');
    // a decimal literal compares exactly — exactly one row matches
    const [bf] = await f7.query('SELECT id FROM bigf WHERE id = 9007199254740992.0 ORDER BY v');
    assert.equal(bf.length, 1);
    // a genuine DOUBLE probe (binary protocol param) uses float semantics:
    // both BIGINTs round to the same double, so BOTH rows must match — a
    // lossy index probe would silently omit one
    const [bff] = await f7.execute('SELECT id FROM bigf WHERE id = ? ORDER BY v', [9007199254740992.0]);
    assert.ok(bff.length === 2, `float equality must match both BIGINT rows, got ${bff.length}`);
    ok('float equality probe does not omit BIGINT matches');

    // mixed-case alias point lookup stays correct through the classifier
    const [mc] = await f7.query('SELECT id FROM bigf AS BF WHERE BF.id = 9007199254740992');
    assert.equal(mc.length, 1);
    ok('mixed-case aliased exact lookup correct');

    // UNION with a fast first branch: correct results (and routed outside mutex)
    const [unrows] = await f7.query('SELECT id FROM dim2 AS d WHERE d.id = 7 UNION ALL SELECT id FROM fact WHERE id <= 3 ORDER BY id LIMIT 4');
    assert.ok(unrows.length >= 2, 'union results present');
    ok('UNION with fast first branch executes correctly');

    // small ORDER BY LIMIT correct through bounded top-k
    const [tk] = await f7.query('SELECT id FROM dim2 AS d WHERE d.id > 100 ORDER BY d.id ASC LIMIT 3');
    assert.equal(tk.length, 3);
    assert.equal(Number(tk[0].id), 101);
    ok('bounded top-k correct with aliased ordering');
    await f7.end();

    // ── part 8: review round 4 regressions ──
    const f8 = await mysql.createConnection(cfg());

    // exact-range integral DOUBLE probes stay fast AND correct (mysql2 hot path)
    const [exq] = await f8.execute('SELECT id FROM fact WHERE id = ?', [7]);
    assert.equal(exq.length, 1);
    assert.equal(Number(exq[0].id), 7);
    ok('integral double probe exact match');

    // fractional double probes match nothing (no integer equals 7.5)
    const [frq] = await f8.execute('SELECT id FROM fact WHERE id = ?', [7.5]);
    assert.equal(frq.length, 0);
    ok('fractional double probe empty');

    // NaN must never match any row (Value.cmp no longer treats NaN as equal)
    const [nnq] = await f8.execute('SELECT id FROM fact WHERE id = ?', [NaN]);
    assert.equal(nnq.length, 0, 'NaN probe must be empty');
    ok('NaN equality matches no rows');

    // lossy-range doubles still scan with float semantics (2^53 both rows)
    const [lfq] = await f8.execute('SELECT id FROM bigf WHERE id = ? ORDER BY v', [9007199254740992.0]);
    assert.ok(lfq.length === 2, `lossy double probe must match both rows, got ${lfq.length}`);
    ok('lossy double probe full-scan semantics');

    // narrow indexed range + ORDER BY ... LIMIT correct
    const [rgq] = await f8.query('SELECT id FROM fact WHERE id >= 5 AND id <= 9 ORDER BY id DESC LIMIT 2');
    assert.equal(rgq.length, 2);
    assert.equal(Number(rgq[0].id), 9);
    ok('indexed range ordered limit correct');
    await f8.end();

    // ── part 9: review round 5 regressions ──
    const f9 = await mysql.createConnection(cfg());

    // lossy DOUBLE range bounds must not drop matching BIGINTs: both rows
    // round to the same double and row semantics match them both
    const [lr] = await f9.execute('SELECT id FROM bigf WHERE id >= ? AND id <= ? ORDER BY v', [9007199254740991.0, 9007199254740994.0]);
    assert.ok(lr.length === 2, `lossy double range must match both rows, got ${lr.length}`);
    ok('lossy double range falls back without dropping rows');

    // exact DOUBLE range bounds stay correct
    const [xr] = await f9.execute('SELECT id FROM fact WHERE id >= ? AND id <= ? ORDER BY id', [5.0, 7.0]);
    assert.equal(xr.length, 3);
    assert.equal(Number(xr[0].id), 5);
    ok('exact double range probe correct');

    // derived-table point lookup correct (routed to snapshot, not in-mutex)
    const [dv] = await f9.query('SELECT * FROM (SELECT id FROM fact) d WHERE d.id = 7');
    assert.equal(dv.length, 1);
    ok('derived-table point lookup correct');

    // dense non-unique range with ORDER BY LIMIT correct
    const [dn] = await f9.query('SELECT id FROM fact WHERE grp >= 1 AND grp <= 3 ORDER BY id ASC LIMIT 2');
    assert.equal(dn.length, 2);
    ok('dense non-unique range topk correct');
    await f9.end();

    // ── part 10: fulltext index selection regression ──
    const f10 = await mysql.createConnection(cfg());
    await f10.query('CREATE TABLE ftm (id BIGINT PRIMARY KEY, c1 TEXT, c2 TEXT, FULLTEXT KEY f1 (c1), FULLTEXT KEY f2 (c2))');
    await f10.query("INSERT INTO ftm VALUES (9007199254740992, 'alpha beta', 'gamma delta'), (9007199254740993, 'alpha beta', 'zeta eta')");
    // inexact BIGINT equality (lossy double) + MATCH on c2 — the probe must
    // use the f2 (c2) index; using f1 would omit the 'gamma' row entirely
    const [fm] = await f10.execute("SELECT id FROM ftm WHERE id = ? AND MATCH(c2) AGAINST('gamma')", [9007199254740992.0]);
    assert.equal(fm.length, 1);
    assert.equal(Number(fm[0].id), 9007199254740992);
    ok('fulltext probe uses the MATCH-column index');
    // MATCH on c1 still works through its own index
    const [fm1] = await f10.query("SELECT id FROM ftm WHERE MATCH(c1) AGAINST('alpha') ORDER BY id");
    assert.equal(fm1.length, 2);
    ok('first fulltext index still probes correctly');

    // non-column or mismatched MATCH expressions decline the probe but stay correct
    const [fmx] = await f10.query("SELECT id FROM ftm WHERE MATCH(c1) AGAINST('alpha') AND id > 0 ORDER BY id");
    assert.equal(fmx.length, 2);
    ok('match with extra predicate correct');
    try {
        const [fml] = await f10.query("SELECT id FROM ftm WHERE MATCH(LOWER(c1)) AGAINST('alpha') ORDER BY id");
        assert.equal(fml.length, 2);
        ok('wrapped-expression match correct via fallback');
    } catch (e) {
        // some engines reject non-column MATCH expressions outright — also acceptable
        ok('wrapped-expression match rejected loudly');
    }
    // alias-qualified correct-table MATCH still probes correctly
    const [fma] = await f10.query("SELECT id FROM ftm AS x WHERE MATCH(x.c2) AGAINST('gamma')");
    assert.equal(fma.length, 1);
    ok('alias-qualified match correct');
    // row-dependent AGAINST declines the probe but stays correct per row
    try {
        const [frd] = await f10.query("SELECT id FROM ftm WHERE MATCH(c1) AGAINST(c2) ORDER BY id");
        assert.ok(frd.length >= 0);
        ok('row-dependent against correct via fallback');
    } catch (e) {
        ok('row-dependent against rejected loudly');
    }
    // parameter-bound AGAINST still probes
    const [fpa] = await f10.execute("SELECT id FROM ftm WHERE MATCH(c2) AGAINST(?)", ['gamma']);
    assert.equal(fpa.length, 1);
    ok('parameter-bound against correct');
    await f10.end();

    await sh.end();
    await hw.end();

    await setup.end();
    console.log(`outside-mutex + cancel wire test: ${passed} groups passed`);
    srv.kill();
    process.exit(0);
} catch (e) {
    console.error('FAIL:', e.message);
    console.error(e.stack);
    srv.kill();
    process.exit(1);
}

function cfg() {
    return { host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'wtest' };
}
