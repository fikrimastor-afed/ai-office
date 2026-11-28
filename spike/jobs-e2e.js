// One real run of a two-task job in a software office: plan card, two coding tasks on their own branches, the office's tests and
// the reviewer, merges into the job branch, and the push card (never approved). Everyone runs on Haiku. The script plays the lead:
// it writes the job and task files the way the generated CLAUDE.md and OFFICE.md tell a lead to, then decides the plan card through
// the real server's HTTP route with the office key. Everything lives in the OS temp folder and is removed at the end unless the run failed.
// Usage: node spike/jobs-e2e.js     (costs some cents; the only network use is the claude runs themselves)
const { spawnSync } = require('child_process'), path = require('path'), fs = require('fs'), os = require('os'), http = require('http');
const G = require('../lib/generate'), D = require('../lib/defaults'), O = require('../lib/office'), md = require('../lib/md');
const { resolveClaude } = require('../lib/chat'), { createServer } = require('../lib/server');
const LIMIT = 10 * 60 * 1000;
const { cmd, pre } = resolveClaude();
const v = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8', windowsHide: true });
if (v.error || v.status !== 0) { console.log('claude is not installed or not on PATH'); process.exit(2); }
console.log('node', process.version, '| claude', v.stdout.trim());

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-e2e-'));
const dir = path.join(root, 'office'), proj = path.join(root, 'project'), bare = path.join(root, 'remote.git');
const hide = (s) => String(s).split(root).join('<temp>').split(root.replace(/\\/g, '/')).join('<temp>');
const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true }); return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
const must = (r, what) => { if (r.code !== 0) throw new Error(`${what} failed: ${r.err || r.out}`); return r.out; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

function api(port, key, method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { 'x-office-key': key, host: `localhost:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* not json */ } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject); req.end(data);
  });
}

// the scratch project: a tiny node package with a passing test, on branch main, with a local bare repo as origin
function setupProject() {
  fs.mkdirSync(proj, { recursive: true });
  must(git(proj, 'init', '-q', '-b', 'main'), 'git init');
  git(proj, 'config', 'user.name', 'Spike'); git(proj, 'config', 'user.email', 'spike@example.invalid');
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'calc', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2) + '\n');
  fs.writeFileSync(path.join(proj, 'sum.js'), 'function sum(a, b) { return a + b; }\nmodule.exports = { sum };\n');
  fs.writeFileSync(path.join(proj, 'test.js'), "const assert = require('assert');\nconst { sum } = require('./sum');\nassert.strictEqual(sum(2, 3), 5);\nconsole.log('ok');\n");
  fs.writeFileSync(path.join(proj, 'README.md'), '# calc\n\nA tiny calculator.\n');
  must(git(proj, 'add', '.'), 'git add'); must(git(proj, 'commit', '-q', '-m', 'first'), 'git commit');
  must(git(root, 'init', '-q', '--bare', '-b', 'main', bare), 'git init --bare');
  must(git(proj, 'remote', 'add', 'origin', bare), 'git remote add');
}
// a software office: lead + Zara, Irfan, Wei Jie, Priya (QA), Hakim (Reviewer); every one on Haiku
function setupOffice() {
  const cfg = G.buildConfig({ company: 'Spike Co', pa: 'Hana', type: 'software', staff: D.SOFTWARE_STAFF.slice(0, 5).map(({ name, role, job }) => ({ name, role, job })) });
  G.writeOffice(dir, cfg);
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  O.updateManager(dir, { model: 'haiku' });
  for (const s of cfg.staff) O.updateStaff(dir, s.id, { model: 'haiku' });
  const p = O.createProject(dir, { title: 'Scratch calc' });
  O.updateProject(dir, p.id, { linked: proj, test: 'npm test' });
  return p.id;
}

(async () => {
  const t0 = Date.now(); let srv = null, failed = false, port = 0;
  const seen = {}; // task id -> statuses passed through, max round
  try {
    setupProject();
    const pid = setupOffice();
    const cfg = O.loadCfg(dir), key = String(cfg.key || '');
    const userHead = must(git(proj, 'rev-parse', 'HEAD'), 'rev-parse'), userBranch = must(git(proj, 'symbolic-ref', '--short', 'HEAD'), 'symbolic-ref');
    process.env.AI_OFFICE_NO_DOCTOOLS = '1';
    srv = createServer(dir); port = await srv.listen(0);
    console.log('office up, project', pid, '| models:', JSON.stringify([cfg.pa.model, ...cfg.staff.map((s) => s.model)]));

    // The script plays the lead: the files are written the way the generated CLAUDE.md and OFFICE.md describe them.
    const JOB = 'sub-and-readme';
    fs.writeFileSync(path.join(dir, 'jobs', `${JOB}.md`), `---\nproject: ${pid}\nstatus: planned\n---\nAdd subtraction and a README usage section\nThe calculator project gets a \`sub\` function next to \`sum\`, with a test, and its README gets a short Usage section. We know it works when \`npm test\` passes and the README shows how to call both functions.\n`);
    await sleep(300);
    const task = (id, role, text) => fs.writeFileSync(path.join(dir, 'tasks', `${id}.md`), `---\nstaff:\nrole: ${role}\nproject: ${pid}\njob: ${JOB}\nkind: code\nstatus: new\n---\n${text}\n`);
    task('add-sub', 'Backend Engineer', 'Add a sub function to the calculator\nIn `sum.js`, add `function sub(a, b)` that returns a minus b, and export it next to `sum`. In `test.js`, add one assertion for it (for example `sub(5, 3)` is 2) after the existing one. You own `sum.js` and `test.js` only. Test with `npm test`. Done means `npm test` passes and prints ok.');
    task('readme-usage', 'Frontend Engineer', 'Add a Usage section to the README\nIn `README.md`, add a `## Usage` section after the first paragraph, with a short example that requires `./sum` and calls `sum(2, 3)` and `sub(5, 3)`. You own `README.md` only; do not change any other file. Done means the section is there.');
    const ids = ['add-sub', 'readme-usage'];

    let planned = false, planAt = 0, planResp = null;
    const snapshot = () => {
      const out = {};
      for (const f of fs.existsSync(path.join(dir, 'tasks')) ? fs.readdirSync(path.join(dir, 'tasks')) : []) {
        if (!f.endsWith('.md')) continue;
        const id = f.slice(0, -3); let p; try { p = md.parse(fs.readFileSync(path.join(dir, 'tasks', f), 'utf8')); } catch { continue; }
        out[id] = p;
        const s = seen[id] || (seen[id] = { statuses: [], round: 0, t0: Date.now() });
        const st = p.fields.status || '?'; if (s.statuses[s.statuses.length - 1] !== st) s.statuses.push(st);
        s.round = Math.max(s.round, Number(p.fields.round) || 0);
      }
      return out;
    };
    const jobStatus = () => (readJson(path.join(dir, '.office', 'jobs.json'), {})[JOB] || {}).status || '(none)';
    const pending = () => O.listApprovals(dir).filter((a) => a.status === 'pending');
    const TERM = ['done', 'failed', 'stopped'];
    let timedOut = false, doneAt = 0;
    while (true) {
      if (Date.now() - t0 > LIMIT) { timedOut = true; break; }
      const all = snapshot();
      if (!planned) {
        const plan = pending().find((a) => a.kind === 'plan');
        if (plan) { planned = true; planAt = Date.now(); console.log('plan card text:\n' + hide(plan.details || plan.action || ''));
          planResp = await api(port, key, 'POST', `/api/approvals/${plan.id}/decide`, { decision: 'approved' }); console.log('plan decision HTTP', planResp.status); }
      }
      const js = jobStatus();
      if (ids.every((i) => all[i] && TERM.includes(all[i].fields.status)) && ['done', 'stopped'].includes(js) && !doneAt) doneAt = Date.now();
      if (doneAt && pending().some((a) => a.kind === 'push')) break;
      if (doneAt && Date.now() - doneAt > 60000) break; // no push card within a minute of the job ending
      await sleep(300);
    }
    // let the lead's wake-up run (the office tells the lead when the job ends) finish, at most 2 minutes more
    const leadResults = () => { try { return fs.readFileSync(path.join(dir, '.office', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter((x) => x.who === 'pa'); } catch { return []; } };
    if (!timedOut) { const l0 = Date.now(); while (Date.now() - l0 < 120000 && Date.now() - t0 < LIMIT && !leadResults().length) await sleep(500); await sleep(3000); }
    const wall = Math.round((Date.now() - t0) / 1000);
    const all = snapshot();
    if (timedOut) {
      failed = true; console.log('\nTIMED OUT after 10 minutes. State:');
      for (const [id, p] of Object.entries(all)) console.log(' ', id, p.fields.status, 'round', p.fields.round || 0);
      console.log('  job', jobStatus(), '| pending approvals', JSON.stringify(pending().map((a) => `${a.kind}:${a.id}`)));
    }

    // ---- report
    const usage = (() => { try { return fs.readFileSync(path.join(dir, '.office', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } })();
    const family = (id) => Object.entries(all).filter(([k, p]) => k === id || p.fields.continues === id || p.fields.reviews === id).map(([k]) => k);
    const sumOf = (rows) => rows.reduce((a, r) => ({ n: a.n + 1, in: a.in + r.input, out: a.out + r.output, cw: a.cw + r.cacheWrite, cr: a.cr + r.cacheRead, cost: a.cost + r.cost }), { n: 0, in: 0, out: 0, cw: 0, cr: 0, cost: 0 });
    console.log('\n===== per task =====');
    for (const id of ids) {
      const p = all[id], fam = family(id), rows = usage.filter((u) => u.kind === 'task' && fam.includes(u.id)), s = sumOf(rows);
      const reviews = Object.entries(all).filter(([, q]) => q.fields.reviews === id);
      console.log(`\n${id}: statuses ${(seen[id] || { statuses: [] }).statuses.join(' > ')} | round ${(seen[id] || {}).round || 0} | model(s) ${[...new Set(rows.map((r) => r.model))].join(',')}`);
      console.log(`  office-written tasks for it: ${fam.filter((x) => x !== id).join(', ') || '(none)'}`);
      for (const [rid, q] of reviews) { const first = String(q.body.split('## Result')[1] || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '(no result)'; console.log(`  reviewer ${rid} (${q.fields.status}) first line: ${first}`); }
      console.log(`  runs ${s.n} | tokens in ${s.in} out ${s.out} cacheWrite ${s.cw} cacheRead ${s.cr} | cost $${s.cost.toFixed(4)}`);
      console.log('  author result:', hide(String((p.body.split('## Result')[1] || '').trim()).slice(0, 500).replace(/\n/g, ' | ')));
    }
    const leadRows = usage.filter((u) => u.who === 'pa'), ls = sumOf(leadRows);
    console.log(`\nlead runs: ${ls.n} | tokens in ${ls.in} out ${ls.out} cacheWrite ${ls.cw} cacheRead ${ls.cr} | cost $${ls.cost.toFixed(4)}`);
    const total = sumOf(usage);
    console.log(`all runs: ${total.n} | cost $${total.cost.toFixed(4)} | wall ${wall}s | plan approved ${planAt ? Math.round((planAt - t0) / 1000) + 's in' : 'never'}`);

    console.log('\n===== git =====');
    const jb = `office/${JOB}`;
    console.log('job branch', jb, 'exists:', git(proj, 'rev-parse', '--verify', '-q', jb).code === 0);
    console.log(hide(git(proj, 'log', '--oneline', `${userBranch}..${jb}`).out || '(no commits beyond the user branch)'));
    for (const f of ['sum.js', 'test.js', 'README.md']) console.log(`--- ${f} on ${jb}:\n${git(proj, 'show', `${jb}:${f}`).out}`);
    console.log('office branches:', git(proj, 'branch', '--list', 'office/*').out.replace(/\n/g, ' ; '));
    const nowHead = git(proj, 'rev-parse', 'HEAD').out, nowBranch = git(proj, 'symbolic-ref', '--short', 'HEAD').out;
    console.log('user branch moved:', nowHead !== userHead || nowBranch !== userBranch, `(branch ${nowBranch}, head ${nowHead === userHead ? 'unchanged' : 'CHANGED'}, status: ${git(proj, 'status', '--porcelain').out || 'clean'})`);
    console.log('origin refs (must be none):', git(bare, 'for-each-ref', '--format=%(refname)').out || '(none)');
    const pushes = pending().filter((a) => a.kind === 'push');
    console.log('pending push approvals:', pushes.length);
    for (const a of pushes) { const r = await api(port, key, 'GET', `/api/approvals/${a.id}`); console.log('push card:\n' + hide(JSON.stringify(r.body && { action: r.body.action, details: r.body.details }, null, 1))); }
    console.log('other pending approvals:', JSON.stringify(pending().filter((a) => a.kind !== 'push').map((a) => a.kind)));
    console.log('job status:', jobStatus());
    const gates = readJson(path.join(dir, '.office', 'gates.json'), {});
    console.log('.office/gates.json:', hide(JSON.stringify(gates)).slice(0, 800));
    const ok = ids.every((i) => all[i] && all[i].fields.status === 'done') && nowHead === userHead && pushes.length === 1 && !timedOut
      && /sub/.test(git(proj, 'show', `${jb}:sum.js`).out) && /Usage/.test(git(proj, 'show', `${jb}:README.md`).out);
    console.log('\nEXPECTATIONS HELD:', ok);
    if (!ok) failed = true;
    if (failed) { // evidence for the findings
      for (const [id, p] of Object.entries(all)) console.log(`\n--- task ${id} (${p.fields.status}, round ${p.fields.round || 0}, reviews ${p.fields.reviews || '-'}):\n${hide(p.body).slice(0, 1500)}`);
      console.log('\nevents tail:\n' + hide(fs.readFileSync(path.join(dir, '.office', 'events.jsonl'), 'utf8').trim().split('\n').slice(-12).join('\n')));
    }
  } catch (e) { failed = true; console.log('SCRIPT ERROR:', hide(e && e.stack || e)); }
  finally {
    if (srv) { try { await srv.close(); } catch { /* closing */ } }
    if (failed) console.log('\nKept for inspection:', root);
    else fs.rmSync(root, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
  }
})();
