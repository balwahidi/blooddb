import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
import { spawn, execSync } from 'child_process';
import fs from 'fs';

const PORT = 13307;
const DIR = '/tmp/rcte-data';
try { execSync("kill $(ps aux | grep 'blooddb --port' | grep -v grep | awk '{print $2}') 2>/dev/null || true"); } catch {}
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const srv = spawn('/home/ubuntu/repos/blooddb-exec/blooddb', ['--port', String(PORT), '--data', DIR, '--db', 'rcte'], {
  env: { ...process.env, BLOODDB_USER: 'root', BLOODDB_PASSWORD: 'rootpw' }, stdio: 'ignore'
});
await new Promise(r => setTimeout(r, 1500));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`ok - ${name}`); }
  else { fail++; console.log(`FAIL - ${name}${extra ? ' :: ' + JSON.stringify(extra) : ''}`); }
}

try {
  const c = await mysql.createConnection({ host: '127.0.0.1', port: PORT, user: 'root', password: 'rootpw', database: 'rcte' });
  await c.query(`CREATE TABLE emp (id INT PRIMARY KEY, name VARCHAR(64), mgr INT)`);
  await c.query(`INSERT INTO emp VALUES (1,'ceo',NULL),(2,'vp1',1),(3,'vp2',1),(4,'ic1',2),(5,'ic2',2),(6,'ic3',3)`);

  // 1. tree traversal with UNION (distinct)
  const [r1] = await c.query(`WITH RECURSIVE sub (id) AS (
      SELECT id FROM emp WHERE name = 'ceo'
      UNION
      SELECT e.id FROM emp e JOIN sub s ON e.mgr = s.id
    ) SELECT id FROM sub ORDER BY id`);
  check('UNION hierarchy traversal reaches all descendants', r1.length === 6 && r1.map(x => x.id).join(',') === '1,2,3,4,5,6', r1);

  // 2. UNION ALL counting with depth column + column-list renaming
  const [r2] = await c.query(`WITH RECURSIVE sub (id, depth) AS (
      SELECT id, 0 FROM emp WHERE name = 'ceo'
      UNION ALL
      SELECT e.id, s.depth + 1 FROM emp e JOIN sub s ON e.mgr = s.id
    ) SELECT id, depth FROM sub ORDER BY depth, id`);
  check('UNION ALL with depth levels', r2.length === 6 && r2[0].depth === 0 && r2[5].depth === 2, r2);

  // 3. depth-limited traversal via WHERE
  const [r3] = await c.query(`WITH RECURSIVE sub (id, depth) AS (
      SELECT id, 0 FROM emp WHERE id = 1
      UNION ALL
      SELECT e.id, s.depth + 1 FROM emp e JOIN sub s ON e.mgr = s.id WHERE s.depth < 1
    ) SELECT COUNT(*) AS n FROM sub`);
  check('WHERE in recursive term limits breadth', r3[0].n === 3, r3);

  // 4. cycle termination with UNION (distinct dedup)
  await c.query(`CREATE TABLE edges (a INT, b INT)`);
  await c.query(`INSERT INTO edges VALUES (1,2),(2,3),(3,1),(3,4)`);
  const [r4] = await c.query(`WITH RECURSIVE reach (node) AS (
      SELECT b FROM edges WHERE a = 1
      UNION
      SELECT e.b FROM edges e JOIN reach r ON e.a = r.node
    ) SELECT DISTINCT node FROM reach ORDER BY node`);
  check('UNION terminates on cyclic graph', r4.map(x => x.node).join(',') === '1,2,3,4' && r4.length === 4, r4);

  // 5. infinite recursion with UNION ALL -> error 3636
  let err5 = null;
  try {
    await c.query(`WITH RECURSIVE inf (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM inf) SELECT COUNT(*) FROM inf`);
  } catch (e) { err5 = e; }
  check('infinite UNION ALL recursion errors 3636', err5 && err5.errno === 3636, err5 && { errno: err5.errno, msg: err5.message });

  // 6. JOIN of recursive CTE against base table + WHERE over CTE result
  const [r6] = await c.query(`WITH RECURSIVE sub (id) AS (
      SELECT id FROM emp WHERE id = 1
      UNION ALL
      SELECT e.id FROM emp e JOIN sub s ON e.mgr = s.id
    ) SELECT e.name FROM emp e JOIN sub s ON e.id = s.id WHERE s.id > 2 ORDER BY e.name`);
  check('JOIN/WHERE over recursive CTE result', r6.length === 4 && r6[0].name === 'ic1', r6);

  // 7. generative series (no base table in recursive term)
  const [r7] = await c.query(`WITH RECURSIVE seq (n) AS (
      SELECT 1
      UNION ALL
      SELECT n + 1 FROM seq WHERE n < 10
    ) SELECT SUM(n) AS total, COUNT(*) AS cnt FROM seq`);
  check('generative 1..10 series sums to 55', r7[0].total === 55 && r7[0].cnt === 10, r7);

  // 8. column-list renaming visible outside the CTE
  const [r8] = await c.query(`WITH RECURSIVE t (renamed_col) AS (
      SELECT id FROM emp WHERE id = 1
      UNION ALL
      SELECT e.id FROM emp e JOIN t ON e.mgr = t.renamed_col WHERE e.id < 4
    ) SELECT renamed_col FROM t ORDER BY renamed_col`);
  check('column-list renaming applied inside and outside', r8.length >= 2 && r8[0].renamed_col === 1, r8);

  // 9. non-recursive WITH RECURSIVE still works
  const [r9] = await c.query(`WITH RECURSIVE x (a) AS (SELECT 42) SELECT a FROM x`);
  check('non-recursive WITH RECURSIVE passthrough', r9[0].a === 42, r9);

  await c.end();
} catch (e) {
  fail++;
  console.log('FATAL', e.message);
} finally {
  srv.kill();
  try { try { execSync("kill $(ps aux | grep 'blooddb --port' | grep -v grep | awk '{print $2}') 2>/dev/null || true"); } catch {} } catch {}
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
