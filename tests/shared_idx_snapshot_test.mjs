// Wave 4B-1 wire proof: zero-clone shared index snapshots for pinned reads.
//
//   node tests/shared_idx_snapshot_test.mjs [port]
//
// Proves:
//   1. pinned reads never serve stale index data across concurrent writes:
//      indexed probes on pinned snapshots always reflect a consistent
//      point-in-time generation.
//   2. generation invalidation is correct: after committed writes, the next
//      pinned read sees the new data (no stale cached bundle).
//   3. TRUNCATE / ALTER / DROP+CREATE never resurrect stale index bundles.
//   4. concurrent readers share one frozen bundle: correct results under
//      pin pressure with heavy write invalidation.

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = parseInt(process.argv[2] || '3431', 10);
const dataDir = `/tmp/bdb_shsnap_${process.pid}`;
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
function fail(name, extra) {
    console.error(`FAIL: ${name}`, extra ?? '');
    process.exit(1);
}

function cfg() {
    return { host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'wtest' };
}

try {
    const setup = await mysql.createConnection(cfg());
    await setup.query('CREATE TABLE items (id INT PRIMARY KEY, grp INT, val INT, KEY k_grp (grp))');
    const rows = [];
    for (let i = 1; i <= 2000; i++) rows.push([i, i % 10, i * 3]);
    await setup.query('INSERT INTO items VALUES ?', [rows]);

    // ── part 1: generation invalidation correctness — sequential write then read ──
    // a GROUP BY scan query pins outside the mutex; the scalar correlated
    // subquery exercises indexed lookups on the pinned snapshot.
    async function pinnedRead(conn) {
        const [r] = await conn.query(
            'SELECT grp, COUNT(*) AS c, (SELECT COUNT(*) FROM items x WHERE x.grp = items.grp) AS xtra FROM items GROUP BY grp ORDER BY grp'
        );
        return r;
    }
    {
        const conn = await mysql.createConnection(cfg());
        const r1 = await pinnedRead(conn);
        if (r1.length !== 10) fail('group count baseline', r1.length);
        const c1 = r1.reduce((a, r) => a + Number(r.c), 0);
        if (c1 !== 2000) fail('baseline row count', c1);
        if (Number(r1[0].xtra) !== Number(r1[0].c)) fail('correlated index probe mismatch baseline', r1[0]);
        // write rows, then read again: the pin must see the new generation
        await conn.query('INSERT INTO items VALUES (9001, 3, 1), (9002, 3, 1)');
        const r2 = await pinnedRead(conn);
        const c2 = r2.reduce((a, r) => a + Number(r.c), 0);
        if (c2 !== 2002) fail('post-insert row count (stale bundle!)', c2);
        const g3 = r2.find(r => r.grp === 3);
        if (Number(g3.c) !== 202 || Number(g3.xtra) !== 202) fail('post-insert grp=3 count', g3);
        // delete them again: next pin must not see them
        await conn.query('DELETE FROM items WHERE id >= 9001');
        const r3 = await pinnedRead(conn);
        const c3 = r3.reduce((a, r) => a + Number(r.c), 0);
        if (c3 !== 2000) fail('post-delete row count (stale bundle!)', c3);
        ok('write generations invalidate cached bundles correctly');
        await conn.end();
    }

    // ── part 2: concurrent write invalidation — reads never error or corrupt ──
    {
        const wconn = await mysql.createConnection(cfg());
        let stopW = false;
        let werr = null;
        const wp = (async () => {
            let n = 0;
            while (!stopW) {
                try {
                    const k = (n % 2000) + 1;
                    await wconn.query('UPDATE items SET val = val + 1 WHERE id = ?', [k]);
                    n += 1;
                } catch (e) { werr = e; return; }
            }
        })();
        const readers = [];
        let badReads = 0;
        for (let i = 0; i < 6; i++) {
            readers.push((async () => {
                const conn = await mysql.createConnection(cfg());
                for (let it = 0; it < 25; it++) {
                    const r = await pinnedRead(conn);
                    const c = r.reduce((a, x) => a + Number(x.c), 0);
                    // every consistent generation of this table has exactly
                    // 2000 rows across 10 groups — anything else is corruption
                    if (c !== 2000 || r.length !== 10) badReads += 1;
                    for (const x of r) {
                        if (Number(x.xtra) !== Number(x.c)) badReads += 1;
                    }
                }
                await conn.end();
            })());
        }
        await Promise.all(readers);
        stopW = true;
        await wp;
        if (werr) fail('writer error during concurrent phase', werr);
        if (badReads > 0) fail('inconsistent pinned reads under write pressure', badReads);
        ok('150 concurrent pinned reads consistent under write invalidation');
    }

    // ── part 3: TRUNCATE / ALTER / DROP+CREATE never resurrect stale bundles ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('TRUNCATE TABLE items');
        const r0 = await pinnedRead(conn);
        if (r0.length !== 0) fail('post-truncate rows visible', r0.length);
        ok('TRUNCATE invalidates index bundles');

        const rows2 = [];
        for (let i = 1; i <= 500; i++) rows2.push([i, i % 5, i]);
        await conn.query('INSERT INTO items VALUES ?', [rows2]);
        const r1 = await pinnedRead(conn);
        if (r1.length !== 5) fail('post-truncate repopulate group count', r1.length);
        const c1 = r1.reduce((a, x) => a + Number(x.c), 0);
        if (c1 !== 500) fail('post-truncate repopulate count', c1);
        ok('repopulation after TRUNCATE correct');

        await conn.query('ALTER TABLE items ADD COLUMN extra INT');
        const r2 = await pinnedRead(conn);
        const c2 = r2.reduce((a, x) => a + Number(x.c), 0);
        if (c2 !== 500) fail('post-alter count', c2);
        ok('ALTER preserves correct pinned reads');

        await conn.query('ALTER TABLE items ADD INDEX k_val (val)');
        const [rv] = await conn.query('SELECT COUNT(*) AS c FROM items WHERE val = 42');
        if (Number(rv[0].c) !== 1) fail('new index after ALTER serves lookups', rv);
        ok('index created after ALTER works');

        await conn.query('DROP TABLE items');
        await conn.query('CREATE TABLE items (id INT PRIMARY KEY, grp INT, val INT, KEY k_grp (grp))');
        await conn.query('INSERT INTO items VALUES (1, 7, 1), (2, 7, 2)');
        const r3 = await pinnedRead(conn);
        const c3 = r3.reduce((a, x) => a + Number(x.c), 0);
        if (c3 !== 2) fail('drop+create fresh table count (stale bundle!)', c3);
        ok('DROP+CREATE never resurrects stale bundles');
        await conn.end();
    }

    // ── part 4: mixed DDL + read pressure ──
    {
        const conn = await mysql.createConnection(cfg());
        for (let round = 0; round < 5; round++) {
            await conn.query(`INSERT INTO items VALUES (${100 + round}, 7, ${round})`);
            const r = await pinnedRead(conn);
            const g7 = r.find(x => x.grp === 7);
            if (!g7) fail('grp 7 missing round ' + round, r);
            if (Number(g7.c) !== 3) fail('grp 7 count round ' + round, g7);
            await conn.query(`DELETE FROM items WHERE id = ${100 + round}`);
        }
        ok('interleaved single writes and pins track generations exactly');
        await conn.end();
    }

    // ── part 5: DROP DATABASE evicts cached index bundles (PR review thread) ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('CREATE DATABASE dropdb_evict');
        await conn.query('USE dropdb_evict');
        await conn.query('CREATE TABLE evict_t (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        await conn.query('INSERT INTO evict_t VALUES (1, 5), (2, 5), (3, 5)');
        // pin a snapshot of the table inside the doomed database so its bundle caches
        const [pre] = await conn.query('SELECT grp, COUNT(*) AS c FROM evict_t GROUP BY grp');
        if (Number(pre[0].c) !== 3) fail('pre-drop pin count', pre);
        await conn.query('USE wtest');
        await conn.query('DROP DATABASE dropdb_evict');
        await conn.query('CREATE DATABASE dropdb_evict');
        await conn.query('USE dropdb_evict');
        await conn.query('CREATE TABLE evict_t (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        await conn.query('INSERT INTO evict_t VALUES (10, 9)');
        const [post] = await conn.query('SELECT grp, COUNT(*) AS c FROM evict_t GROUP BY grp');
        if (post.length !== 1 || Number(post[0].c) !== 1 || Number(post[0].grp) !== 9) {
            fail('post-drop+create reads leaked a stale cached bundle', post);
        }
        ok('DROP DATABASE evicts cached bundles; recreated db reads only fresh data');
        await conn.query('USE wtest');
        await conn.query('DROP DATABASE dropdb_evict');
        await conn.end();
    }

    // ── part 6: pinned reads probe narrow secondary-index ranges (PR review thread) ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('DROP TABLE IF EXISTS rng_t');
        await conn.query('CREATE TABLE rng_t (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        const rrows = [];
        for (let i = 1; i <= 2000; i++) rrows.push([i, i % 10]);
        await conn.query('INSERT INTO rng_t VALUES ?', [rrows]);
        // a narrow secondary-index range probe nested inside a pinning (GROUP BY)
        // query exercises the snapshot range path: grp BETWEEN 2 AND 4 covers
        // 3 groups x 200 rows = 600, constant for every outer group row.
        const [r] = await conn.query(
            'SELECT grp, COUNT(*) AS c, (SELECT COUNT(*) FROM rng_t x WHERE x.grp BETWEEN 2 AND 4) AS xtra FROM rng_t GROUP BY grp ORDER BY grp'
        );
        if (r.length !== 10) fail('group count', r.length);
        for (const row of r) {
            if (Number(row.xtra) !== 600) fail('pinned secondary range probe wrong count', row);
        }
        // same shape across a write-invalidation boundary
        await conn.query("INSERT INTO rng_t VALUES (5001, 3)");
        const [r2] = await conn.query(
            'SELECT grp, COUNT(*) AS c, (SELECT COUNT(*) FROM rng_t x WHERE x.grp BETWEEN 2 AND 4) AS xtra FROM rng_t GROUP BY grp ORDER BY grp'
        );
        for (const row of r2) {
            if (Number(row.xtra) !== 601) fail('post-write pinned secondary range probe stale', row);
        }
        await conn.query("DELETE FROM rng_t WHERE id = 5001");
        await conn.query('DROP TABLE rng_t');
        ok('pinned secondary-index range probes return correct, generation-consistent results');
        await conn.end();
    }

    // ── part 7: outer-qualified range predicates never probe the inner index ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('DROP TABLE IF EXISTS outer_t');
        await conn.query('CREATE TABLE outer_t (id INT PRIMARY KEY, grp INT)');
        await conn.query('INSERT INTO outer_t VALUES (1, 3), (2, 99)');
        await conn.query('DROP TABLE IF EXISTS inner_t');
        await conn.query('CREATE TABLE inner_t (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        // 10 inner rows, only 3 with grp in [2,4]
        const irows = [];
        for (let i = 1; i <= 10; i++) irows.push([i, i <= 3 ? i + 1 : 50 + i]);
        await conn.query('INSERT INTO inner_t VALUES ?', [irows]);
        // the range predicate is on the OUTER column o.grp: for o.grp=3 it is true
        // for EVERY inner row (count 10); for o.grp=99 false (count 0). A probe of
        // the inner index would wrongly count 3.
        const [or] = await conn.query(
            'SELECT o.id, (SELECT COUNT(*) FROM inner_t x WHERE o.grp BETWEEN 2 AND 4) AS c FROM outer_t o ORDER BY o.id'
        );
        if (or.length !== 2 || Number(or[0].c) !== 10 || Number(or[1].c) !== 0) {
            fail('outer-qualified range probed inner index', or);
        }
        // exact review scenario: outer table SAME NAME as inner, inner aliased —
        // the base-name qualifier binds to the OUTER row and must never probe.
        await conn.query('CREATE TABLE same_nm (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        await conn.query('INSERT INTO same_nm VALUES (1, 3), (2, 9)');
        const [sr] = await conn.query(
            'SELECT same_nm.id, (SELECT COUNT(*) FROM same_nm AS x WHERE same_nm.grp BETWEEN 2 AND 4) AS c FROM same_nm ORDER BY same_nm.id'
        );
        // outer row 1 (grp=3): predicate true for BOTH inner rows -> 2; row 2 (grp=9): false -> 0
        if (sr.length !== 2 || Number(sr[0].c) !== 2 || Number(sr[1].c) !== 0) {
            fail('same-name correlated range probed inner index', sr);
        }
        // positive control: the INNER alias qualifier must probe correctly —
        // x.grp BETWEEN 2 AND 4 matches exactly the one inner row with grp=3
        // regardless of the outer row.
        const [pr] = await conn.query(
            'SELECT same_nm.id, (SELECT COUNT(*) FROM same_nm AS x WHERE x.grp BETWEEN 2 AND 4) AS c FROM same_nm ORDER BY same_nm.id'
        );
        if (pr.length !== 2 || Number(pr[0].c) !== 1 || Number(pr[1].c) !== 1) {
            fail('inner-alias-qualified range probe wrong', pr);
        }
        await conn.query('DROP TABLE same_nm');
        ok('correlated outer-qualified range predicates never probe the inner index');
        await conn.query('DROP TABLE outer_t');
        await conn.query('DROP TABLE inner_t');
        await conn.end();
    }

    // ── part 8: overflow in range bounds errors 1690 in every form ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('DROP TABLE IF EXISTS ovf_t');
        await conn.query('CREATE TABLE ovf_t (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        await conn.query('INSERT INTO ovf_t VALUES (1, 3), (2, 9)');
        const big = '(99999999999999.99 * 99999999999999.99)';
        for (const [label, sql] of [
            ['BETWEEN', `SELECT COUNT(*) AS c FROM ovf_t WHERE grp BETWEEN 0 AND ${big}`],
            ['ge/le pair', `SELECT COUNT(*) AS c FROM ovf_t WHERE grp >= 0 AND grp <= ${big}`],
        ]) {
            let errno = 0;
            try { await conn.query(sql); } catch (e) { errno = e.errno; }
            if (errno !== 1690) fail('overflow range bound must error 1690 (' + label + ')', errno);
        }
        // sanity: in-range decimal arithmetic bounds still evaluate normally
        const [norm] = await conn.query('SELECT COUNT(*) AS c FROM ovf_t WHERE grp BETWEEN (1.5 + 0.5) AND (3.5 + 0.5)');
        if (Number(norm[0].c) !== 1) fail('normal arithmetic bounds wrong', norm);
        ok('overflowing range bounds surface error 1690 in both BETWEEN and ge/le forms');
        await conn.query('DROP TABLE ovf_t');
        await conn.end();
    }

    // ── part 9: an overflowing sibling range is never masked by a valid probe ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('DROP TABLE IF EXISTS mask_t');
        await conn.query('CREATE TABLE mask_t (id INT PRIMARY KEY, grp INT, KEY k_grp (grp))');
        await conn.query('INSERT INTO mask_t VALUES (1, 3), (2, 9)');
        for (const [label, sql] of [
            ['sibling first', 'SELECT COUNT(*) AS c FROM mask_t WHERE (grp >= 0 AND grp <= 9223372036854775808) AND grp BETWEEN 2 AND 3'],
            ['sibling last', 'SELECT COUNT(*) AS c FROM mask_t WHERE grp BETWEEN 2 AND 3 AND (grp >= 0 AND grp <= 9223372036854775808)'],
        ]) {
            let errno = 0;
            try { await conn.query(sql); } catch (e) { errno = e.errno; }
            if (errno !== 1690) fail('overflowing sibling must surface 1690 (' + label + ')', errno);
        }
        const [ctl] = await conn.query('SELECT COUNT(*) AS c FROM mask_t WHERE (grp >= 0 AND grp <= 100) AND grp BETWEEN 2 AND 3');
        if (Number(ctl[0].c) !== 1) fail('non-overflow control wrong', ctl);
        ok('overflowing sibling range predicates never mask error 1690 behind an index probe');
        await conn.query('DROP TABLE mask_t');
        await conn.end();
    }

    // ── part 10: pinned aggregate/top-k planners defer selective secondary ranges correctly ──
    {
        const conn = await mysql.createConnection(cfg());
        await conn.query('DROP TABLE IF EXISTS plan_t');
        await conn.query('CREATE TABLE plan_t (id INT PRIMARY KEY, uval INT, grp INT, UNIQUE KEY k_uval (uval), KEY k_grp (grp))');
        const prows = [];
        for (let i = 1; i <= 2000; i++) prows.push([i, i * 7, i % 10]);
        await conn.query('INSERT INTO plan_t VALUES ?', [prows]);
        // aggregate over a narrow secondary range nested in a pinning outer query:
        // grp 2..4 -> 600 rows regardless of which plan executes it
        const [ag] = await conn.query(
            'SELECT (SELECT COUNT(*) FROM plan_t x WHERE x.grp BETWEEN 2 AND 4) AS c, COUNT(*) AS outer_c FROM plan_t GROUP BY grp ORDER BY grp LIMIT 1'
        );
        if (Number(ag[0].c) !== 600) fail('pinned aggregate range count wrong', ag);
        // ordered-limit over a narrow UNIQUE secondary range: exact row set
        const [ul] = await conn.query(
            'SELECT id FROM plan_t WHERE uval BETWEEN 700 AND 770 ORDER BY uval LIMIT 3'
        );
        if (ul.length !== 3 || Number(ul[0].id) !== 100) fail('unique secondary range ordered-limit wrong', ul);
        ok('pinned planners serve selective secondary ranges with correct results');
        await conn.query('DROP TABLE plan_t');
        await conn.end();
    }

    console.log(`shared-index-snapshot wire test: ${passed} groups passed`);
} catch (e) {
    console.error('FATAL', e);
    process.exitCode = 1;
} finally {
    srv.kill();
}
