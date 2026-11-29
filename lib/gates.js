// Gates: what the office does around a coding task in a software office (kind: code or test, with a project).
// Before it starts: its own worktree <office>/worktrees/<task id> on branch office/<task id>, cut from the
// job's branch office/<job id> (or the project's current branch for a task with no job).
// A new worktree first runs the project's setup command (office.json projectChecks), then the staff's run.
// After its run: leftovers committed, the project's tests run (a failure gives the author a follow-up),
// then (a task of a job, or one with review: yes) a reviewer's review, the branch merged into the job's branch,
// the worktree removed. Test failures and review changes share one round count: past MAX_ROUNDS the boss decides
// (an approval of kind rounds: accept, again or stop).
// The office's own record of every worktree lives in .office/gates.json (staff cannot edit it);
// the branch:, worktree: and base: lines in a task file are copies for people and are never read back.
// Staff can write in the office folder, so every folder the office runs git in is checked first: no links.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const md = require('./md');
const R = require('./repo');
const { linkedFolders } = require('./generate');
const { chatEnv } = require('./chat');
const { commandOk } = require('../office-files/guard');
const O = require('./office');

const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const SHA = /^[0-9a-f]{40,64}$/;
const NOT_READY = 'The project folder has changes that are not committed (or no branch checked out). Commit or stash them, then press Start again on the job.';
const NOT_READY_TASK = 'The project folder has changes that are not committed (or no branch checked out). Commit or stash them and the task will start.';
const NO_REPO = 'No branch: the project folder is not a git repository.';
const OFF_JOB = 'This task continues work that is not part of its job. Write it as a new task in the job.';
const NO_PROJECT = 'This task has no project the office can work in. Set project: to a project from the Projects page.';
const IN_PLACE = 'This ran in the office folder: no branch, tests or review.';
const DAMAGED = "The office's records are damaged (gates.json).";
const CODE_BAD = "The project's code folder is not a plain folder inside the office.";
const ROOT_BAD = (dir) => `The office's worktrees folder is not a plain folder. Remove what is at ${path.join(dir, 'worktrees')} and try again.`;
const CLASH = (id) => `A task and a job cannot have the same name ("${id}").`;
const CASE = (id) => `Two names that differ only in capital letters cannot be used together ("${id}").`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
// a link inside the project's .git shows as the code folder text; a git folder too big to check says so
const plainWhy = (pl) => (/too large/.test(pl.err || '') ? pl.err : CODE_BAD);
const FIX_GONE = 'The follow-up to fix the merge did not finish.';
const TESTS_GONE = 'The follow-up to fix the tests did not finish.';
const MAX_ROUNDS = 2; // rounds of fixes (failing tests or review changes, one count) before the boss decides
const STOPPED = (b) => `Stopped by the boss while the office was finishing it. Branch ${b} is in the project folder.`;
const NO_REVIEWER = 'Review: no reviewer on the team.';
const REVIEW_GONE = 'The review did not finish.';
const REVIEW_FIX_GONE = "The follow-up with the reviewer's changes did not finish.";
const ACCEPTED = 'Accepted by the boss without a passing review.';
const ACCEPTED_TESTS = (cmd) => `Accepted by the boss: the tests did not pass (${cmd}).`;
const MOVED = 'The work changed after it was sent for review.';
const KEPT_MOVING = 'The work kept changing while it was being reviewed.';
const NO_REVIEWER_NOW = 'No reviewer is on the team any more.';
const TESTS_LEFT = 'Files the tests left behind';
const NOT_MERGED = 'Files changed after the review were not merged.';
const OPEN = (b) => `The branch ${b} is open in the project folder. Switch that folder to another branch, then press Start on the job.`;
const NO_VERDICT = 'The reviewer gave no verdict line.';
const NO_ORIGIN = (id) => `No remote named origin: the branch office/${id} is in the project folder.`;
const APPROVE_PUSH = 'Approve pushes this one branch with your own git login. Nothing else is pushed.';
const TARGET_CHANGED = 'The push address changed after the approval was created. Nothing was pushed.';
const BRANCH_MOVED = 'The branch changed after the approval was created. Nothing was pushed.';
const PROJECT_MOVED = 'The project folder changed after the approval was created. Nothing was pushed.';
// A web address with a name or password in it is shown without that part (never stored, never printed).
const scrub = (s) => String(s || '').replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s'"]*@/gi, '$1');
const CHOICES = 'Accept merges it as it is. One more round sends it back once more. Stop ends the task; its branch stays in the project.';
// Every line indented four spaces: no line of it can start a heading or close the fence.
const indent = (s) => String(s).split('\n').map((l) => `    ${l}`).join('\n');
const gone = (r) => (r && r.why === 'tests' ? TESTS_GONE : r && r.why === 'review' ? REVIEW_FIX_GONE : FIX_GONE); // a fix follow-up that did not finish
const fence = (tail) => `\`\`\`\n${indent(tail)}\n\`\`\``;
// A review's first non-empty line decides: VERDICT: pass or VERDICT: changes. findings: the rest (at most 6,000 characters).
const VERDICT = /^VERDICT\s*:\s*(pass|changes)[\s.!?,;:]*$/i;
function verdict(text) {
  const lines = String(text || '').split(/\r?\n/), i = lines.findIndex((l) => l.trim()), m = i >= 0 ? VERDICT.exec(lines[i].trim()) : null;
  return { pass: !!m && m[1].toLowerCase() === 'pass', none: !m, findings: (m ? lines.slice(i + 1) : lines).join('\n').trim().slice(0, 6000) };
}
const WIP = 'Work in progress (uncommitted when the task ended)';
const LIVE = ['new', 'working', 'checking'];
const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const key = (p) => { try { return fold(fs.realpathSync(p)); } catch { return fold(path.resolve(p)); } };
const plain = (p) => { try { const s = fs.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
const there = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } }; // also a broken link

// projects/<id>/code may be used only when every part is a real folder inside the real office folder.
function ownOk(dir, id) {
  const base = path.join(fs.realpathSync(dir), 'projects', id), pdir = path.join(dir, 'projects', id), code = path.join(pdir, 'code');
  if (!plain(path.join(dir, 'projects')) || !plain(pdir) || key(pdir) !== fold(base)) return false;
  if (!there(code)) return true; // the office makes it
  if (!plain(code) || key(code) !== fold(path.join(base, 'code'))) return false;
  const gd = path.join(code, '.git');
  if (!there(gd)) return true;
  if (!plain(gd)) return false;
  const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  return !['objects', 'refs', path.join('refs', 'heads'), 'HEAD', 'config', 'worktrees'].some((e) => isLink(path.join(gd, e)));
}

// The repo of a project: its boss-set linked folder when that is a git repo; else projects/<id>/code when it has none.
function projectRepo(dir, id) {
  if (!FILE_ID.test(String(id || '')) || !fs.existsSync(path.join(dir, 'projects', id))) return { repo: '', how: 'none', why: `There is no project "${id}".` };
  const link = linkedFolders(dir).find((l) => l.project === id);
  if (link) return R.isRepo(link.path) ? { repo: path.resolve(link.path), how: 'linked', why: '' } : { repo: '', how: 'none', why: NO_REPO };
  let ok = false; try { ok = ownOk(dir, id); } catch { ok = false; }
  return { repo: path.join(dir, 'projects', id, 'code'), how: 'own', why: ok ? '' : CODE_BAD };
}

// ---- project checks: the office itself runs the boss's test or setup command (no guard in front, so commandOk is strict)
const CHECK_MS = 10 * 60 * 1000, TAIL_CHARS = 6000, TAIL_LINES = 60;
const live = new Map(); // pid -> ledger file of each check running now: killed (and unrecorded) with the office if it exits
const keepTail = (kept, chunk) => (kept + chunk).slice(-TAIL_CHARS); // only the end of the output is ever kept
// The whole process tree: taskkill /t on Windows; elsewhere the check's own process group (it was started detached).
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true });
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
}
process.on('exit', () => { for (const [pid, f] of live) { killTree(pid); ledgerSet(f, pid, null); } });
// The office's own environment without its markers (no AI_OFFICE_*, no Claude session variables), plus CI=1.
function checkEnv(cwd) {
  const env = chatEnv(cwd, '');
  for (const k of Object.keys(env)) if (/^AI_OFFICE_/i.test(k)) delete env[k];
  return { ...env, CI: '1' };
}
// The office's list of checks running now (.office/checks.json { <pid>: { cmd, at } }): a restart kills what an office that died left.
const readLedger = (f) => { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } };
function ledgerSet(f, pid, v) {
  if (!f || !pid) return;
  try {
    const all = readLedger(f); if (v) all[pid] = v; else delete all[pid];
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(all)); fs.renameSync(tmp, f);
  } catch { /* best effort */ }
}
// The time this computer started, in ms (to the second): a record from another boot names a pid that means nothing now.
const bootTime = () => Math.round((Date.now() - require('os').uptime() * 1000) / 1000) * 1000;
// Linux: when the process started, in ms (field 22 of /proc/<pid>/stat is clock ticks since boot, usually 100 a second).
// null when it cannot be read: then only the record's boot and age decide.
function startedAt(pid) {
  try {
    const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), ticks = Number(f.slice(f.lastIndexOf(')') + 2).split(' ')[19]);
    return Number.isFinite(ticks) ? bootTime() + ticks * 10 : null;
  } catch { return null; }
}
// Kill the recorded checks an office that died left running. Only a record of this boot, not in the future and no older
// than maxAge, whose process group exists (Linux: and started within 5 s of the record) is killed; every record is dropped.
function killRecorded(f, maxAge) {
  const all = readLedger(f), now = Date.now(), boot = bootTime();
  for (const [k, x] of Object.entries(all)) {
    const pid = Number(k);
    if (!Number.isInteger(pid) || pid <= 1 || !x || typeof x.at !== 'number' || typeof x.boot !== 'number') continue;
    if (Math.abs(x.boot - boot) > 5000 || x.at > now || now - x.at > maxAge) continue;
    if (process.platform !== 'win32') {
      try { process.kill(-pid, 0); } catch { continue; } // no such group: the pid leads nothing
      const st = startedAt(pid);
      if (st != null && Math.abs(st - x.at) > 5000) continue; // a different process now has that pid
    }
    killTree(pid);
  }
  const left = readLedger(f); for (const k of Object.keys(all)) delete left[k]; // handled: dropped (a check recorded meanwhile stays)
  if (Object.keys(all).length) try { fs.writeFileSync(f, JSON.stringify(left)); } catch { /* gone */ }
}
// Runs one project check in cwd. Resolves { ok, code, tail, timedOut, stopped?, refused? }; the promise has stop().
// ledger (optional): the .office/checks.json file the running check is recorded in.
// Only the last lines of output are kept as it streams. Windows: npm, pnpm, yarn and composer are .cmd files, which
// need cmd.exe, so there (only there) it runs through the shell: commandOk allows no character cmd.exe reads specially.
function runCheck(cwd, cmd, { timeoutMs = CHECK_MS, ledger = '' } = {}) {
  let child = null, stopped = false, timedOut = false, out = '';
  const p = new Promise((resolve) => {
    const c = commandOk(cmd); // again, right before it runs: the stored value may be from an older version
    if (!c.ok) return resolve({ ok: false, code: null, tail: `That command cannot be used as a project check: ${c.reason}`, timedOut: false, refused: true });
    const win = process.platform === 'win32', [prog, ...args] = cmd.split(' '), opts = { cwd, env: checkEnv(cwd), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
    let done = false, err = '', timer = null;
    const settle = (code) => {
      if (done) return; done = true; clearTimeout(timer); if (child) { live.delete(child.pid); ledgerSet(ledger, child.pid, null); }
      const lines = out.split(/\r?\n/); while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      const tail = [...lines.slice(-TAIL_LINES), ...(err ? [err] : []), ...(timedOut ? [`The check timed out after ${timeoutMs < 60000 ? `${timeoutMs / 1000} seconds` : `${Math.round(timeoutMs / 60000)} minutes`}.`] : [])].join('\n').slice(-TAIL_CHARS);
      resolve({ ok: code === 0 && !err && !timedOut && !stopped, code: code == null ? null : code, tail, timedOut, ...(stopped ? { stopped: true } : {}) });
    };
    let isDir = false; try { isDir = fs.statSync(cwd).isDirectory(); } catch { isDir = false; }
    if (!isDir) { err = "The task's folder is missing."; return settle(null); }
    const plainErr = (e) => (e && e.code === 'ENOENT' ? `The program "${prog}" was not found on this computer.` : e.message);
    try { child = win ? spawn(cmd, { ...opts, shell: true }) : spawn(prog, args, { ...opts, detached: true }); } catch (e) { err = plainErr(e); return settle(null); }
    if (child.pid) { live.set(child.pid, ledger); ledgerSet(ledger, child.pid, { pid: child.pid, cmd, at: Date.now(), boot: bootTime() }); }
    const add = (d) => { out = keepTail(out, d); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', add); child.stderr.on('data', add);
    timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.on('error', (e) => { err = plainErr(e); settle(null); });
    child.on('exit', () => { if (!win) killTree(child.pid); }); // what the check left running goes too
    child.on('close', (code) => settle(code));
  });
  p.stop = () => { stopped = true; if (child) killTree(child.pid); };
  return p;
}

class Gates {
  // opts: { dir, loadCfg(), say?(text) (one line in the manager's chat), jobOf?(id) -> job | null, checkMs? (time limit of a check) }; .tasks is set by whoever made the Tasks
  constructor({ dir, loadCfg, say, jobOf, checkMs, tell, onJobBranch }) {
    this.dir = dir; this.loadCfg = loadCfg; this.say = say || (() => {}); this.jobOf = jobOf || (() => null);
    this.onJobBranch = onJobBranch || (() => {}); // onJobBranch(jobId, sha): the commit a job's branch was cut from, for the office's job record
    this.told = new Set(); // jobs (or small tasks) whose hold was already said in the chat
    this.tell = tell || (() => {}); // tell(text, { kind: 'activity' | 'error', wake? }): a line in the manager's chat, and (wake) one manager run
    this.checkMs = checkMs || CHECK_MS;
    this.runs = new Map(); // task id -> its tests check while it runs
    this.ledger = path.join(dir, '.office', 'checks.json');
    this.queue = new Set(); // tasks waiting in their repo's line for afterRun (no step of theirs has started)
    this.root = path.join(dir, 'worktrees');
    this.reg = path.join(dir, '.office', 'gates.json');
    this.servedFile = path.join(dir, '.office', 'served.json');
    this.pushFile = path.join(dir, '.office', 'pushes.json');
    this.chain = new Map(); // repo -> the last merge in line
    this.damagedWait = new Set(); // tasks held while gates.json could not be read: looked at again once it can
    this.tasks = null;
  }

  load() { try { const j = JSON.parse(fs.readFileSync(this.reg, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } }
  // gates.json is there but cannot be read: coding tasks hold, nothing is written over it (a missing file is just empty).
  corrupt() {
    let t; try { t = fs.readFileSync(this.reg, 'utf8'); } catch (e) { return e.code !== 'ENOENT'; }
    try { const j = JSON.parse(t); return !(j && typeof j === 'object' && !Array.isArray(j)); } catch { return true; }
  }
  // A task the office would give a branch (or a follow-up or review of one), while its records cannot be read.
  damagedHold(t) { return this.software() && (['code', 'test', 'review'].includes(String(t.kind || '').trim()) || !!t.continues) && this.corrupt() ? DAMAGED : ''; }
  save(data) {
    if (this.corrupt()) throw new Error(DAMAGED);
    fs.mkdirSync(path.dirname(this.reg), { recursive: true });
    const tmp = `${this.reg}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, this.reg);
  }
  ok(r) { return r && typeof r === 'object' && r.repo && r.wt && r.branch ? r : null; }
  rec(id) { return this.ok(this.load()[id]); }
  setRec(id, r) { const all = this.load(); if (r) all[id] = r; else delete all[id]; this.save(all); }
  read(id) { try { return this.tasks.read(id); } catch { return null; } }
  // <office>/worktrees is a real folder (made when missing) that really is there, not a link elsewhere.
  rootReady() {
    try {
      if (!there(this.root)) fs.mkdirSync(this.root);
      return plain(this.root) && key(this.root) === fold(path.join(fs.realpathSync(this.dir), 'worktrees'));
    } catch { return false; }
  }

  // The boss's test and setup commands for a project (office.json projectChecks; never the project file).
  checksOf(project) {
    let all = {}; try { all = (this.loadCfg() || {}).projectChecks || {}; } catch { /* none */ }
    const c = FILE_ID.test(String(project || '')) && Object.prototype.hasOwnProperty.call(all, project) ? all[project] || {} : {};
    return { test: String(c.test || '').trim(), setup: String(c.setup || '').trim() };
  }
  // Only in a software office, for code and test tasks of a project.
  software() { try { return (this.loadCfg() || {}).type === 'software'; } catch { return false; } }
  coding(t) { return this.software() && ['code', 'test'].includes(String(t.kind || '').trim()) && !!String(t.project || '').trim(); }
  // A coding task, or a follow-up of one (whatever its kind).
  applies(t) { return this.coding(t) || (this.software() && !!this.via(t)); }
  // A code or test task the office cannot give a branch (no project, or a project with no usable folder): why, or ''.
  inPlace(t) {
    if (!this.software() || !['code', 'test'].includes(String(t.kind || '').trim()) || this.via(t)) return '';
    const p = String(t.project || '').trim(); if (!p) return NO_PROJECT;
    const pr = projectRepo(this.dir, p); return pr.how === 'none' ? pr.why || NO_PROJECT : '';
  }
  // A coding task of a job is never run without its gates: it fails before running when it cannot have them.
  ungated(t) {
    const src = t.job && this.software() ? this.via(t) : '', r = src && this.rec(src); // the line it goes on with must be its job's
    if (r && r.into !== `office/${String(t.job)}`) return OFF_JOB;
    const why = t.job ? this.inPlace(t) : ''; return !why ? '' : why === NO_PROJECT ? NO_PROJECT : `${why} ${NO_PROJECT}`;
  }
  // A follow-up of a task the office made a worktree for: it shares that worktree and branch.
  via(t) { const src = t.continues || this.rerunOf(t); return src && FILE_ID.test(String(src)) && this.rec(src) ? src : ''; }
  // The task a Run again made this one from (the office's own list, never the again: line alone), or ''.
  rerunOf(t) { if (!t.again || !this.tasks || !this.tasks.reruns) return ''; const o = this.tasks.reruns()[t.id]; return o === t.again ? o : ''; }
  // The office's own conflict follow-up for task <orig>: its end sends the office back to <orig>.
  // Known by the id the office recorded, not by the fixes: line in the file.
  fixOf(t) { const reg = this.load(); return Object.keys(reg).find((o) => FILE_ID.test(o) && this.ok(reg[o]) && reg[o].fix === t.id) || ''; }
  // The task ends through afterRun (it has its own worktree record and is not a conflict follow-up).
  owns(t) { return this.applies(t) && !!this.rec(t.id) && !this.fixOf(t) && !this.reviewOf(t); }
  // The office's own review task for task <orig>: known by the id the office recorded, never by the reviews: line.
  reviewOf(t) { const reg = this.load(); return Object.keys(reg).find((o) => FILE_ID.test(o) && this.ok(reg[o]) && reg[o].reviewTask === t.id) || ''; }
  // A rounds approval the office made: the task it is for, or ''. Every rounds card the office made for a task is in its roundsApprovals (the current one is roundsApproval).
  taskOfApproval(aid) {
    const reg = this.load(), mine = (r) => r.roundsApproval === aid || (Array.isArray(r.roundsApprovals) && r.roundsApprovals.includes(aid));
    return Object.keys(reg).find((o) => FILE_ID.test(o) && this.ok(reg[o]) && mine(reg[o])) || '';
  }
  // A repo the office keeps itself (projects/<id>/code) must still be a plain repo before any git step.
  repoOk(repo) {
    const own = key(repo).startsWith(fold(path.join(key(this.dir), 'projects')) + path.sep);
    if (!own) return true;
    let ok = false; try { ok = ownOk(this.dir, path.basename(path.dirname(repo))); } catch { ok = false; }
    if (!ok) return false;
    return R.plainRepo(repo).ok;
  }
  repoWhy(repo) { if (this.repoOk(repo)) return ''; const pl = R.plainRepo(repo); return pl.ok ? CODE_BAD : plainWhy(pl); }
  // The worktree a task uses (its own record, or the one of the task it continues).
  wtOf(t, reg) { const src = t.continues || this.rerunOf(t), r = this.ok(reg[t.id]) || (src && this.ok(reg[src])); return r ? key(r.wt) : ''; }

  // Job and task ids share the office/ branch names.
  // Windows and Mac ignore case in file and branch names: Fix and fix would share one branch and one folder.
  clash(t) {
    if (!this.coding(t)) return '';
    if (this.jobOf(t.id) || this.jobIds().some((j) => same(j, t.id))) return CLASH(t.id);
    return Object.keys(this.load()).some((k) => k !== t.id && same(k, t.id)) ? CASE(t.id) : '';
  }
  jobClash(jobId) {
    if (!this.software()) return '';
    const reg = this.load(); if (Object.keys(reg).some((k) => same(k, jobId) && this.ok(reg[k]))) return CLASH(jobId);
    return this.jobIds().some((j) => j !== jobId && same(j, jobId)) ? CASE(jobId) : '';
  }
  jobIds() { try { return fs.readdirSync(path.join(this.dir, 'jobs')).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)); } catch { return []; } }
  // A planned job whose id is a task's branch: no plan card; said once.
  planHold(jobId) {
    const why = this.jobClash(jobId);
    if (why && !this.told.has(jobId)) { this.told.add(jobId); const j = this.jobOf(jobId); this.say(`Job "${(j && j.title) || jobId}": ${why}`); }
    return why;
  }

  // Why the repo cannot take this task yet ('' when it can). Creates the job branch (and projects/<id>/code) when needed.
  ready(t, memo) {
    const pr = projectRepo(this.dir, String(t.project).trim());
    if (pr.how === 'none') return '';
    const job = t.job ? String(t.job) : '', k = `${pr.repo}\n${job}`;
    if (memo && memo.has(k)) return memo.get(k);
    const why = !this.rootReady() ? ROOT_BAD(this.dir) : (job && this.jobClash(job)) || this.check(pr, job);
    if (memo) memo.set(k, why);
    const tell = job || `task:${t.id}`;
    if (!why) this.told.delete(tell);
    else if (!this.told.has(tell)) { this.told.add(tell); const j = job && this.jobOf(job); this.say(`${j ? `Job "${j.title}"` : `Task "${t.title || t.id}"`}: ${why}`); }
    return why;
  }
  check(pr, job) {
    if (pr.why) return pr.why;
    if (pr.how === 'own') { const e = R.ensureRepo(pr.repo); if (!e.ok) return e.err; const pl = R.plainRepo(pr.repo); if (!pl.ok) return plainWhy(pl); }
    if (job && R.branchExists(pr.repo, `office/${job}`)) { const c = R.safeConfig(pr.repo); return c.ok ? '' : c.err; }
    const st = R.state(pr.repo);
    if (!st.ok) return st.err || (job ? NOT_READY : NOT_READY_TASK);
    if (!st.hasCommits || st.detached || !st.clean) return job ? NOT_READY : NOT_READY_TASK;
    if (!job) return '';
    const b = R.createBranch(pr.repo, `office/${job}`, st.branch);
    if (!b.ok) return `Could not make the job's branch: ${b.err}`;
    const h = R.git(pr.repo, ['rev-parse', '--verify', '-q', `refs/heads/office/${job}`]); if (h.ok) this.onJobBranch(job, h.out);
    return '';
  }

  // Called by the engine for a new task that is otherwise ready: a reason to hold it, or ''.
  hold(t, memo) {
    const dh = this.damagedHold(t); if (dh) return dh;
    if (this.software() && this.reviewOf(t)) return this.reviewerHold(t, t.staff);
    if (this.coding(t) && !this.via(t)) return this.ready(t, memo);
    return this.software() && this.via(t) && !this.rootReady() ? ROOT_BAD(this.dir) : '';
  }
  // A follow-up waits while another task that uses the same worktree is working, checking, or new and ahead of it.
  // Returns that task's id, or ''. The office's own conflict follow-up never waits here (its task is checking for it).
  turn(t, all) {
    if (!this.software() || !this.via(t) || this.fixOf(t)) return '';
    const reg = this.load(), wt = this.wtOf(t, reg); if (!wt) return '';
    const ahead = (x) => x.created < t.created || (x.created === t.created && x.id < t.id);
    const other = all.find((x) => x.id !== t.id && (['working', 'checking'].includes(x.status) || (x.status === 'new' && ahead(x))) && this.wtOf(x, reg) === wt);
    return other ? other.id : '';
  }
  // A job was approved: its branch is made now (or the hold is said once).
  jobApproved(jobId) {
    if (!this.tasks || !this.software()) return;
    try {
      const t = this.tasks.list().filter((x) => x.job === jobId && x.status === 'new' && this.coding(x) && !this.via(x)).pop(); // oldest
      if (t) this.ready(t);
    } catch { /* looked at again when its task is ready */ }
  }
  // Start a held job again (the Start button): forget that it was said, look again now.
  recheck(jobId) {
    this.told.delete(jobId);
    if (this.tasks) for (const x of this.tasks.list()) { // a finished task held because the boss had its branch open: look again
      const r = x.job === jobId && x.status === 'checking' ? this.rec(x.id) : null;
      if (r && r.open) { this.told.delete(`open:${x.id}`); this.tasks.check(x.id); }
    }
    const t = this.tasks ? this.tasks.list().filter((x) => x.job === jobId && x.status === 'new' && this.coding(x) && !this.via(x)).pop() : null;
    const reason = t ? this.ready(t) : '';
    if (this.tasks) this.tasks.scan();
    return { ok: !reason, reason };
  }

  // Before a coding task starts. { ok, cwdNote (for the prompt), note (for the board), hold?, reason }
  // staff: who the engine is about to run it as.
  prepare(t, staff) {
    const dh = this.damagedHold(t); if (dh) return { ok: false, hold: true, reason: dh };
    if (this.software() && (String(t.kind || '').trim() === 'review' || this.reviewOf(t))) { // a review reads, never writes (a staff-written one too; only the recorded one counts)
      const of = this.reviewOf(t), r = of && this.rec(of);
      if (r) { const why = this.reviewerHold(t, staff || t.staff); if (why) return { ok: false, hold: true, reason: why }; }
      return { ok: true, readOnly: true, ...(r ? { cwdNote: `The change to review is in ${r.wt} (branch ${r.branch}). Read it there. Do not edit anything.` } : {}) };
    }
    const ug = this.ungated(t); if (ug) return { ok: false, reason: ug };
    if (!this.applies(t)) return this.inPlace(t) ? { ok: true, note: IN_PLACE } : { ok: true };
    if (!this.rootReady()) return { ok: false, hold: true, reason: ROOT_BAD(this.dir) };
    const from = this.via(t);
    let r;
    if (from) { // a follow-up: the same worktree and branch, opened again if it was removed
      r = { ...this.rec(from) };
      for (const k of ['fix', 'tries', 'round', 'why', 'reviewTask', 'reviewTries', 'verdict', 'reviewed', 'tested', 'roundsApproval', 'roundsApprovals', 'wait', 'extra', 'last', 'accepted', 'resend', 'reviewedSha', 'moves', 'changes', 'noReviewer', 'fixText']) delete r[k];
      if (!there(r.wt)) {
        const bad = this.repoWhy(r.repo);
        if (bad) return { ok: false, hold: true, reason: bad };
        const a = R.addWorktree(r.repo, r.wt, r.branch, !R.branchExists(r.repo, r.branch) && r.into ? r.into : '', this.root); // merged and gone: cut again from the job's branch
        if (!a.ok) return { ok: false, reason: `Could not open the branch ${r.branch} again: ${a.err}` };
        delete r.setup; // a new worktree: its setup runs again
      } else if (!plain(r.wt)) return { ok: false, reason: `The task's own copy of the project at ${r.wt} is not a plain folder.` };
    } else {
      const pr = projectRepo(this.dir, String(t.project).trim());
      if (pr.how === 'none') return { ok: true, note: `${pr.why}\n${IN_PLACE}` };
      const why = this.ready(t);
      if (why) return { ok: false, hold: true, reason: why };
      const job = t.job ? String(t.job) : '';
      const base = job ? `office/${job}` : R.state(pr.repo).branch;
      if (!base) return { ok: false, hold: true, reason: NOT_READY_TASK };
      r = { repo: pr.repo, wt: path.join(this.root, t.id), branch: `office/${t.id}`, base, into: job ? base : '', project: String(t.project).trim(), author: staff || t.staff || '',
        ...(!job && String(t.review || '').trim().toLowerCase() === 'yes' ? { review: true } : {}) }; // asked for when it started (a later edit changes nothing)
      const a = R.addWorktree(r.repo, r.wt, r.branch, base, this.root);
      if (!a.ok) return { ok: false, reason: `Could not make the task's own copy of the project: ${a.err}` };
      const h = R.git(r.repo, ['rev-parse', '--verify', '-q', `refs/heads/${r.branch}`]); if (h.ok) r.baseSha = h.out; // the commit it was cut from (the push card's base)
    }
    this.setRec(t.id, r);
    try { this.tasks.write(t.id, { branch: r.branch, worktree: r.wt, base: r.base }); } catch { /* file removed */ }
    const setup = this.checksOf(r.project || t.project).setup; // once per worktree, before the staff's run
    return { ok: true, worktree: r.wt, cwdNote: `Work only in ${r.wt}. It is its own copy of the project on branch ${r.branch}. Commit your work there (git -C "${r.wt}" add ... then commit). Do not switch branches.`,
      ...(setup && r.setup !== 'done' ? { setup } : {}) };
  }
  // The project's setup in the task's new worktree. A promise (with stop()) of { ok, tail, note, stopped? }.
  setUp(id, cmd) {
    const r = this.rec(id);
    const run = r && plain(r.wt) ? runCheck(r.wt, cmd, { timeoutMs: this.checkMs, ledger: this.ledger }) : Object.assign(Promise.resolve({ ok: false, tail: 'The task\'s own copy of the project is not there.' }), { stop() {} });
    const p = run.then((res) => {
      if (res.ok) { // every record of this worktree knows its setup ran
        const all = this.load(), wt = key(r.wt);
        for (const [k, x] of Object.entries(all)) if (this.ok(x) && key(x.wt) === wt) all[k] = { ...x, setup: 'done' };
        this.save(all);
      }
      return { ...res, note: res.ok ? '' : res.refused ? res.tail : `The project's setup failed (${cmd}).\n\n${fence(res.tail)}` };
    });
    p.stop = run.stop;
    return p;
  }
  // The boss stops a task still waiting in its repo's line: it leaves the line (true), and stops like a task between steps.
  unqueue(id) { return this.queue.delete(id); }
  // The boss stops a task while its tests run: the check is killed (afterRun then ends it as stopped).
  stopTests(id) { const run = this.runs.get(id); if (!run) return false; run.stop(); return true; }

  // After the run ended fine (the task is checking): leftovers committed, then the merge, one at a time per repo.
  // Resolves { status: 'done' | 'failed' | 'checking', note }; 'checking' means a follow-up was written and
  // the engine calls afterRun again when that follow-up ends.
  afterRun(t) {
    if (this.damagedHold(t)) { this.damagedWait.add(t.id); return Promise.resolve({ status: 'checking', stage: 'merge' }); } // not finished until the records can be read
    const r = this.rec(t.id);
    if (!r) return Promise.resolve({ status: 'failed', note: 'The office has no record of this task\'s branch.' });
    const prev = this.chain.get(r.repo) || Promise.resolve();
    this.queue.add(t.id);
    const stage = (s) => { if (this.tasks && this.tasks.setStage) this.tasks.setStage(t.id, s); };
    if (this.checksOf(r.project || t.project).test) setImmediate(() => { if (this.queue.has(t.id)) stage('line'); }); // still in line behind another task's test run
    const turn = () => { if (!this.queue.delete(t.id)) return { status: 'stopped' }; stage('merge'); return this.finishOne(t.id); }; // stopped while in line: nothing to do
    const next = prev.then(turn, turn)
      .catch((e) => ({ status: 'failed', note: `Could not finish the task: ${e.message}` }));
    this.chain.set(r.repo, next);
    return next;
  }
  async finishOne(id) {
    let r = this.rec(id);
    if (!r) return { status: 'failed', note: 'The office has no record of this task\'s branch.' };
    const fix = r.fix && this.read(r.fix);
    if (r.fix && this.cut(r.fix) && r.fixText && !(fix && ['new', 'working', 'done'].includes(fix.status))) return this.refix(id, r); // cut off by a restart: not a try
    if (fix && ['new', 'working'].includes(fix.status)) return { status: 'checking', ...(['tests', 'review'].includes(r.why) ? { stage: r.why } : {}) }; // its follow-up is still on the way
    if (r.wait === 'boss') return { status: 'checking', stage: (r.last || {}).kind === 'tests' ? 'tests' : 'review' }; // the boss decides (a rounds approval)
    if (r.resend) return this.giveBack(id, r); // the boss chose one more round
    const rv = r.reviewTask && !r.verdict && this.read(r.reviewTask);
    if (rv && ['new', 'working'].includes(rv.status)) return { status: 'checking', stage: 'review' }; // the review is on the way
    if (!this.rootReady()) return { status: 'failed', note: ROOT_BAD(this.dir) };
    const bad = this.repoWhy(r.repo); if (bad) return { status: 'failed', note: bad };
    if (!there(r.wt)) return { status: 'failed', note: `The task's own copy of the project at ${r.wt} is gone. Nothing was merged.` };
    // A pass on the commit the review was asked for: nothing is committed now. What is left uncommitted (a reviewer's own
    // test run, say) was not reviewed: it goes with the worktree.
    const frozen = !r.accepted && !!r.reviewedSha && this.head(r) === r.reviewedSha && this.passWaits(r);
    let left = '';
    if (frozen) { const st = R.git(r.wt, ['status', '--porcelain', '--untracked-files=all']); if (st.ok && st.out) left = NOT_MERGED; }
    else {
      const c = R.commitAll(r.repo, r.wt, r.branch, this.root, WIP);
      if (!c.ok) return { status: 'failed', note: this.saveWhy(r, c) };
    }
    const lines = [];
    if (r.accepted) lines.push((r.last || {}).kind === 'tests' ? ACCEPTED_TESTS(r.last.cmd) : ACCEPTED); // the boss's choice: no more gates; says what did not pass last
    else {
      // the tests gate: the boss's test command for the project, in the worktree (not again for commits that already passed)
      const tests = this.checksOf(r.project || (this.read(id) || {}).project).test;
      let said = 'Tests: none set for this project.';
      const head = tests ? this.head(r) : '';
      if (tests && head && r.tested && r.tested.sha === head) said = r.tested.said;
      else if (tests) {
        const stage = (s) => { if (this.tasks && this.tasks.setStage) this.tasks.setStage(id, s); };
        stage('tests');
        const run = runCheck(r.wt, tests, { timeoutMs: this.checkMs, ledger: this.ledger });
        this.runs.set(id, run);
        let res; try { res = await run; } finally { this.runs.delete(id); stage('merge'); }
        r = this.rec(id) || r;
        if (res.stopped) { this.drop(r, id); return { status: 'stopped', note: STOPPED(r.branch) }; } // leftovers were saved before the tests
        if (res.refused) { this.drop(r, id); return { status: 'failed', note: res.tail }; }
        if (!res.ok) return this.testsFail(id, r, tests, res.tail);
        if (!this.rootReady()) return { status: 'failed', note: ROOT_BAD(this.dir) };
        const bad2 = this.repoWhy(r.repo); if (bad2) { this.drop(r, id); return { status: 'failed', note: bad2 }; } // drop() leaves a repo that is not plain alone
        // what the test run itself left is committed: that head is the tested (and reviewed) commit; the tests do not run again for it
        const c2 = R.commitAll(r.repo, r.wt, r.branch, this.root, TESTS_LEFT);
        if (!c2.ok) return { status: 'failed', note: this.saveWhy(r, c2) };
        said = `Tests: passed (${tests}).`;
        this.setRec(id, { ...this.rec(id), tested: { sha: this.head(r), said } });
      }
      // the review gate (a task of a job, or one with review: yes)
      const rev = this.reviewStep(id, this.rec(id) || r);
      if (rev.end) return rev.end;
      lines.push(...[rev.line, said, left].filter(Boolean));
    }
    r = this.rec(id) || r;
    const said = lines.join('\n');
    if (!r.into) {
      this.drop(r, id);
      return { status: 'done', note: `${said}\nThe branch ${r.branch} is left in the project folder for the boss.\nBranch: ${r.branch}.` };
    }
    // what was tested and reviewed is what is merged: that commit, by its id
    const sha = (r.reviewed && r.reviewedSha) || this.head(r);
    if (!sha) return { status: 'failed', note: `The branch ${r.branch} cannot be read. Nothing was merged.` };
    const open = this.openWhy(r); if (open) return this.holdOpen(id, r, open);
    if (r.open) { r = { ...r }; delete r.open; this.setRec(id, r); }
    const marks = this.markers(r, sha); // conflict markers an earlier git merge of the author's left in the work: back to the author
    const m = marks.length ? { ok: false, conflict: true, marks: true, files: marks } : R.merge(r.repo, r.into, sha, r.branch);
    if (m.open) return this.holdOpen(id, r, OPEN(r.into));
    if (m.ok) { this.drop(r, id); this.dropBranch(r, sha); return { status: 'done', note: `${said}\nBranch: ${r.into}.` }; }
    if (!m.conflict) return { status: 'failed', note: `Could not merge into ${r.into}: ${m.err}` };
    const files = m.files.join(', ');
    if ((r.tries || 0) >= 1) { this.drop(r, id); return { status: 'failed', note: m.marks ? `The branch ${r.branch} still has conflict markers. Files: ${files}.` : `The branch ${r.branch} still does not merge into ${r.into}. Files: ${files}.` }; }
    const t = this.read(id);
    if (!t || !t.staff || !this.tasks) return { status: 'failed', note: m.marks ? `The branch ${r.branch} has conflict markers. Files: ${files}.` : `The branch ${r.branch} does not merge into ${r.into}. Files: ${files}.` };
    const fixText = m.marks ? `Your branch has conflict markers (<<<<<<< or >>>>>>>) left from a merge. Files: ${files}. In ${r.wt}, fix them, commit, and report.`
      : `Your branch does not merge into the job's branch. Files: ${files}. In ${r.wt}, run git merge ${r.into}, fix the conflicts, commit, and report.`;
    // the pass was for the commit that does not merge: the author's fix is a change like any other (committed, tested, reviewed again)
    const next = { ...r, tries: 1, fix: '', why: 'merge', fixText, reviewTask: '', reviewTries: 0 };
    for (const k of ['reviewed', 'reviewedSha', 'verdict']) delete next[k];
    this.setRec(id, next);
    const fid = this.tasks.add(t.staff, fixText, { from: 'pa', project: t.project || '', job: t.job || '', kind: 'code', continues: id, fixes: id });
    this.setRec(id, { ...this.rec(id), fix: fid }); this.serve(fid, id);
    setImmediate(() => { try { this.tasks.scan(); } catch { /* next change */ } }); // the follow-up waited for the record
    return { status: 'checking', note: `${m.marks ? 'Conflict markers' : 'Merge conflict'} in ${files}: a follow-up was given to the author.` };
  }
  // Files whose new lines start with <<<<<<< or >>>>>>> (left from a merge) in the work to merge.
  markers(r, sha) {
    const d = R.git(r.repo, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `refs/heads/${r.into}...${sha}`]);
    if (!d.ok) return [];
    const files = new Set(); let cur = '';
    for (const l of d.out.split('\n')) { const f = /^\+\+\+ b\/(.*)$/.exec(l); if (f) cur = f[1]; else if (cur && /^\+(<{7}|>{7})( |$)/.test(l)) files.add(cur); }
    return [...files].slice(0, 20);
  }
  // A task's branch merged into its job's branch goes (the work is on the job's branch now). Only an office/ task branch that is
  // checked out nowhere and still on the merged commit; never the job's branch, never an unmerged one.
  dropBranch(r, sha) {
    if (!r.into || r.branch === r.into || !r.branch.startsWith('office/') || there(r.wt)) return; // its worktree is still used by another task
    if (!R.git(r.repo, ['merge-base', '--is-ancestor', sha, `refs/heads/${r.into}`]).ok || R.openIn(r.repo, [r.branch]).length) return;
    R.git(r.repo, ['update-ref', '-d', `refs/heads/${r.branch}`, sha]);
  }
  // The job's branch or the task's branch is checked out in a folder that is not the task's own worktree (the boss's): '' or why.
  openWhy(r) { const w = R.openIn(r.repo, [r.into, r.branch]).find((x) => key(x.dir) !== key(r.wt)); return w ? OPEN(w.branch) : ''; }
  // Nothing in the boss's folder is moved: the task waits (checking) until Start on the job, or a restart.
  holdOpen(id, r, why) {
    this.setRec(id, { ...r, open: why });
    if (!this.told.has(`open:${id}`)) { this.told.add(`open:${id}`); const t = this.read(id); this.say(`Task "${(t && t.title) || id}": ${why}`); }
    return { status: 'checking', stage: 'merge' };
  }
  // Why the work in the worktree could not be committed.
  saveWhy(r, c) {
    const wb = /^The work is on branch (.+), not \S+\.$/.exec(c.err);
    return !wb ? `Could not save the work in ${r.wt}: ${c.err}`
      : wb[1] === 'no branch' ? `The work is not on a branch (detached), not on ${r.branch}. Nothing was merged. The worktree is still at ${r.wt} until the office restarts.`
        : `The work is on branch ${wb[1]}, not ${r.branch}. Nothing was merged. The worktree is still at ${r.wt} until the office restarts; commits on ${wb[1]} stay in the project.`;
  }
  // A pass is waiting to be used: the recorded review's verdict, or an earlier pass.
  passWaits(r) { const v = r.verdict; return !!r.reviewed || !!(r.reviewTask && v && v.task === r.reviewTask && v.status === 'done' && verdict(v.result).pass); }
  // Before any other look at a recorded review task: the office's own staff:/role: choice is put back when the file was edited.
  reviewerFix(t) { return this.software() && this.reviewOf(t) ? this.reviewerHold(t, t.staff) : ''; }
  // The commit the task's branch is on now ('' when it cannot be read).
  head(r) { const x = R.git(r.repo, ['rev-parse', '--verify', '-q', `refs/heads/${r.branch}`]); return x.ok ? x.out : ''; }
  // The tests failed: one more round for the author, or the boss decides.
  testsFail(id, r, cmd, tail) { return this.roundOrBoss(id, r, { kind: 'tests', cmd, text: String(tail || '').slice(-6000) }); }
  // last: { kind: 'tests' | 'review', text (the tail or the findings), cmd?, none? (no verdict line) }.
  // Test failures and review changes share one count: past MAX_ROUNDS (plus each round the boss added) the boss decides.
  roundOrBoss(id, r, last) {
    const t = this.read(id);
    if (!t || !t.staff || !this.tasks) return this.noAuthor(id, r, last);
    const next = { ...r, last };
    return (Number(r.round) || 0) >= MAX_ROUNDS + (Number(r.extra) || 0) ? this.askBoss(id, next) : this.giveBack(id, next);
  }
  noAuthor(id, r, last) {
    this.drop(r, id);
    return { status: 'failed', note: last.kind === 'tests' ? `The project's tests fail (${last.cmd}).\n\n${fence(last.text)}` : `The reviewer asked for changes.\n\n${fence(last.text)}` };
  }
  // A follow-up for the author in the same worktree with the last findings (round goes up).
  giveBack(id, r) {
    const t = this.read(id), last = r.last || {}, tests = last.kind === 'tests', round = (Number(r.round) || 0) + 1;
    if (!t || !t.staff || !this.tasks) return this.noAuthor(id, r, last);
    const text = tests ? `The project's tests fail after your change (${last.cmd}). Fix it in ${r.wt}, commit, and report.\n\n${fence(last.text)}`
      : `The reviewer asked for changes.${last.none ? ` ${NO_VERDICT}` : ''}\n\n${fence(last.text)}\n\nFix these in ${r.wt}, commit, and report.`;
    // changes: the reviewer's open findings (until a pass), kept for the boss if the reviewer leaves the team
    const next = { ...r, round, fix: '', why: tests ? 'tests' : 'review', reviewTask: '', reviewTries: 0, fixText: text, ...(tests ? {} : { changes: { text: last.text, none: !!last.none } }) };
    for (const k of ['verdict', 'wait', 'resend', 'noReviewer']) delete next[k];
    this.setRec(id, next);
    try { this.tasks.write(id, { round }); } catch { /* a copy for people */ }
    const fid = this.tasks.add(t.staff, text, { from: 'pa', project: t.project || '', job: t.job || '', kind: 'code', continues: id, fixes: id });
    this.setRec(id, { ...this.rec(id), fix: fid }); this.serve(fid, id);
    setImmediate(() => { try { this.tasks.scan(); } catch { /* next change */ } });
    return { status: 'checking', stage: tests ? 'tests' : 'review', note: `${tests ? "The project's tests fail" : 'The reviewer asked for changes'}: a follow-up was given to the author.` };
  }
  // A follow-up an office restart cut off: the same follow-up again (same text, same round; a restart is not a try).
  refix(id, r) {
    const t = this.read(id);
    if (!t || !t.staff || !this.tasks) { this.drop(r, id); return { status: 'failed', note: gone(r) }; }
    const fid = this.tasks.add(t.staff, r.fixText, { from: 'pa', project: t.project || '', job: t.job || '', kind: 'code', continues: id, fixes: id }, { scan: false, avoid: r.fix });
    this.setRec(id, { ...r, fix: fid }); this.serve(fid, id);
    setImmediate(() => { try { this.tasks.scan(); } catch { /* next change */ } });
    return { status: 'checking', ...(['tests', 'review'].includes(r.why) ? { stage: r.why } : {}) };
  }
  // Cut off by this start's restart (the engine's own list, not the file's interrupted: line).
  cut(id) { return !!(id && this.tasks && this.tasks.cut && this.tasks.cut.has(id)); }
  // The tasks the office wrote for other tasks (reviews, fix follow-ups): a persistent list, never pruned. Not part of a job's plan.
  // .office/served.json { <office task id>: <reviewed or fixed task id> }: its own file (gates.json holds only task records).
  readServed() { try { const j = JSON.parse(fs.readFileSync(this.servedFile, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } }
  serve(oid, id) {
    const m = { ...this.readServed(), [oid]: id };
    fs.mkdirSync(path.dirname(this.servedFile), { recursive: true });
    const tmp = `${this.servedFile}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(m, null, 2)); fs.renameSync(tmp, this.servedFile);
  }
  served() { return new Set(Object.keys(this.readServed())); }
  // Once, at start: the list an older version kept inside gates.json (an object of strings, not a task's record) moves to its file.
  moveServed() {
    const all = this.load(), m = all.served;
    if (!m || typeof m !== 'object' || Array.isArray(m) || this.ok(m) || !Object.values(m).every((v) => typeof v === 'string')) return;
    const cur = this.readServed();
    for (const [k, v] of Object.entries(m)) if (!Object.prototype.hasOwnProperty.call(cur, k)) this.serve(k, v);
    delete all.served; this.save(all);
  }
  // Past the rounds: an approval of kind rounds (recorded here, where staff cannot write), and the task waits for the boss.
  askBoss(id, r) {
    this.setRec(id, { ...r, wait: 'boss' });
    this.card(id);
    return { status: 'checking', stage: (r.last || {}).kind === 'tests' ? 'tests' : 'review' };
  }
  card(id) {
    const r = this.rec(id);
    const a = O.addApproval(this.dir, { from: 'Office', ...this.roundsCard(id), project: r.project || '', kind: 'rounds', ref: id }, { office: true, avoid: r.roundsApproval });
    const cur = this.rec(id);
    this.setRec(id, { ...cur, roundsApproval: a.id, roundsApprovals: [...(Array.isArray(cur.roundsApprovals) ? cur.roundsApprovals : []), a.id].slice(-20) });
  }
  // The rounds card the boss sees, built from the office's own record (never from the approval file, which staff can write).
  roundsCard(id) {
    const r = this.rec(id); if (!r) return null;
    const t = this.read(id) || {}, last = r.last || {}, job = r.into ? r.into.replace(/^office\//, '') : '', j = job ? this.jobOf(job) : null;
    let team = []; try { team = (this.loadCfg() || {}).staff || []; } catch { team = []; }
    const text = `${last.none ? `${NO_VERDICT}\n` : ''}${String(last.text || '').trim()}`.trim();
    return { action: `Task "${t.title || id}" has not passed after ${Number(r.round) || 0} rounds`,
      details: [`Written by ${(team.find((s) => s.id === t.staff) || {}).name || t.staff || 'a staff'}.`, ...(job ? [`Job: ${(j && j.title) || job}.`] : []),
        ...(r.project ? [`Project: ${r.project}.`] : []), `Branch: ${r.branch}.`, ...(r.noReviewer ? ['', NO_REVIEWER_NOW] : []), '', 'Last findings:',
        indent((last.kind === 'tests' ? text.slice(-3000) : text.slice(0, 3000)) || '(none)'), '', CHOICES].join('\n'), project: r.project || '' };
  }
  // A task waiting for the boss whose card was deleted or no longer pending (edited) gets a fresh card.
  roundsCards() {
    if (!this.tasks) return;
    for (const [id, r] of Object.entries(this.load())) {
      if (!FILE_ID.test(id) || !this.ok(r) || r.wait !== 'boss') continue;
      const t = this.read(id); if (!t || t.status !== 'checking') continue;
      let live = false; try { live = !!r.roundsApproval && O.getApproval(this.dir, r.roundsApproval).status === 'pending'; } catch { /* gone */ }
      if (!live) this.card(id);
    }
  }
  // The boss can still decide this card: the task is checking and waits for exactly this approval.
  waitsFor(id, aid) { const r = this.rec(id), t = this.read(id); return !!(r && t && t.status === 'checking' && r.wait === 'boss' && r.roundsApproval === aid); }
  // The boss decided (only through the decide route): accept merges as it is, again gives one more round, stop ends the task.
  decided(id, decision) {
    const r = this.rec(id); if (!r || !this.tasks) return;
    const rest = { ...r }; delete rest.wait;
    if (decision === 'stop') { this.setRec(id, rest); this.tasks.stop(id); return; }
    this.setRec(id, decision === 'accept' ? { ...rest, accepted: true } : { ...rest, extra: (Number(r.extra) || 0) + 1, resend: true });
    this.tasks.check(id);
  }

  // The review gate. { line } to go on (merge), or { end } (what afterRun answers now).
  // A pass counts only for the commit the review was asked for (reviewedSha): work that changed since gets a new review.
  reviewStep(id, r) {
    if (!r.into && r.review !== true) return { line: '' };
    const head = this.head(r);
    if (r.reviewed && head && head === r.reviewedSha) return { line: r.reviewed };
    const t = this.read(id), who = t ? this.reviewer(this.authorOf(r, id)) : null;
    if (!who) { // nobody can review: open findings go to the boss; otherwise the gate is skipped
      if (r.changes && !r.reviewed) return { end: this.askBoss(id, { ...r, last: { kind: 'review', ...r.changes }, noReviewer: true }) };
      return { line: NO_REVIEWER };
    }
    if (r.reviewed) return this.moved(id, r, t, who); // passed, but the branch moved on since (a merge fix, or anything else)
    if (r.reviewTask) {
      const v = r.verdict && r.verdict.task === r.reviewTask ? r.verdict : null; // what the office saw when the run ended, never the task file
      if (v && v.status === 'done') {
        const p = verdict(v.result);
        if (p.pass && (!head || head !== r.reviewedSha)) return this.moved(id, r, t, who);
        if (p.pass) { const line = `Review: passed (${v.name || 'the reviewer'}).`, next = { ...r, reviewed: line }; delete next.changes; this.setRec(id, next); return { line }; }
        return { end: this.roundOrBoss(id, r, { kind: 'review', text: p.findings, none: p.none }) };
      }
      if (this.cut(r.reviewTask) && !v) return { end: this.writeReview(id, r, t, who, { tries: Number(r.reviewTries) || 1 }) }; // a restart is not a try
      if ((Number(r.reviewTries) || 0) >= 2) { this.drop(r, id); return { end: { status: 'failed', note: REVIEW_GONE } }; } // a fresh one did not finish either
    }
    return { end: this.writeReview(id, r, t, who) };
  }
  // The work changed after it was sent for review: a new review of the new commit (not a round), at most twice.
  moved(id, r, t, who) {
    const n = (Number(r.moves) || 0) + 1;
    if (n > 2) { this.drop(r, id); return { end: { status: 'failed', note: KEPT_MOVING } }; }
    const next = { ...r, moves: n }; delete next.reviewed;
    return { end: this.writeReview(id, next, t, who, { moved: true, tries: 1 }) };
  }
  // The author the office recorded when the task's worktree was made (older records: the task file's staff).
  authorOf(r, id) { return r.author || (this.read(id) || {}).staff || ''; }
  // Who may review: an active staff whose role says review, never the task's author.
  canReview(staff, r, id) {
    let team = []; try { team = (this.loadCfg() || {}).staff || []; } catch { team = []; }
    const s = team.find((x) => x.id === staff);
    return !!s && /review/i.test(String(s.role || '')) && staff !== this.authorOf(r, id);
  }
  // A recorded review task about to be queued or run as someone who may not review it: the office writes its own choice
  // back into the file (staff:/role:) and it is queued again ('' when it is fine). With no reviewer left it is stopped.
  reviewerHold(t, staff) {
    const of = this.reviewOf(t), r = of && this.rec(of); if (!r) return '';
    let team = []; try { team = (this.loadCfg() || {}).staff || []; } catch { team = []; }
    const author = this.authorOf(r, of), mine = String((team.find((s) => s.id === author) || {}).role || '').trim().toLowerCase(), role = String(t.role || '').trim();
    const fine = staff ? this.canReview(staff, r, of) : /review/i.test(role) && role.toLowerCase() !== mine && team.some((s) => s.id !== author && String(s.role || '').trim().toLowerCase() === role.toLowerCase());
    if (fine) return '';
    const who = this.reviewer(author);
    try { this.tasks.write(t.id, who ? (who.staff ? { staff: who.staff, role: '' } : { staff: '', role: who.role }) : { status: 'stopped', finished: new Date().toISOString() }, who ? undefined : 'Stopped: no reviewer on the team.'); } catch { /* gone */ }
    setImmediate(() => { try { this.tasks.scan(); } catch { /* next change */ } });
    return 'Waiting for a reviewer';
  }
  // Any active staff whose role says review, never the author: { role } (the first free one takes it), or { staff } when
  // the author has that same role. null: no reviewer on the team.
  reviewer(author) {
    let team = []; try { team = (this.loadCfg() || {}).staff || []; } catch { team = []; }
    const role = (s) => String(s.role || '').trim(), revs = team.filter((s) => s.id !== author && /review/i.test(role(s)));
    if (!revs.length) return null;
    const mine = role(team.find((s) => s.id === author) || {}).toLowerCase(), pick = revs.find((s) => role(s).toLowerCase() !== mine);
    return pick ? { role: role(pick) } : { staff: revs[0].id };
  }
  // opts: { tries (default: 2 for a replacement, else 1), moved (the work changed: a note, and no again:) }
  writeReview(id, r, t, who, opts = {}) {
    let team = []; try { team = (this.loadCfg() || {}).staff || []; } catch { team = []; }
    const aid = this.authorOf(r, id), author = (team.find((s) => s.id === aid) || {}).name || aid || 'a staff', job = r.into ? r.into.replace(/^office\//, '') : '';
    const sha = this.head(r) || 'HEAD'; // the exact commit sent for review (the office's own git call)
    const text = `Review task ${id} ("${t.title || id}") by ${author}. Branch ${r.branch}, in ${r.wt}. Review exactly this commit: ${sha}. See the change with git -C "${r.wt}" diff ${r.base}...${sha} (or log -p). Read the diff, not just the summary. Start your report with VERDICT: pass or VERDICT: changes, then your findings with file and line. Do not edit anything.${opts.moved ? `\n\n${MOVED}` : ''}`;
    const again = r.reviewTask && !opts.moved ? { again: r.reviewTask } : {};
    const rid = this.tasks.add(who.staff || '', text, { from: 'pa', project: r.project || '', job, kind: 'review', reviews: id, ...(who.staff ? {} : { role: who.role }), ...again }, { scan: false, avoid: r.reviewTask });
    const next = { ...r, author: aid, reviewTask: rid, reviewTries: opts.tries || (r.reviewTask ? 2 : 1), reviewedSha: sha }; delete next.verdict;
    this.setRec(id, next); this.serve(rid, id);
    setImmediate(() => { try { this.tasks.scan(); } catch { /* next change */ } }); // recorded first: its run gets the review's tools and folder
    return { status: 'checking', stage: 'review' };
  }
  // The engine tells the office how its review task ended (status and report) and who it ran it as, into the office's own
  // record. A run as someone who may not review counts as not finished.
  reviewEnded(id, rid, status, result, name, staff) {
    const r = this.rec(id);
    if (r && r.reviewTask === rid) this.setRec(id, { ...r, verdict: { task: rid, status: this.canReview(staff, r, id) ? status : 'refused', result: String(result || '').slice(0, 20000), name: String(name || '') } });
  }
  // A checking task whose review ended (or was stopped or deleted while waiting): the office goes on with it.
  // Answers a key naming that state ('' when there is nothing to go on with): the engine looks once per state.
  // A pass already used, the boss's choice, or a follow-up still on its way: nothing to do but wait.
  reviewGone(t) {
    const r = this.rec(t.id); if (!r || !r.reviewTask || r.wait === 'boss' || r.reviewed) return '';
    const f = r.fix && this.read(r.fix); if (f && ['new', 'working'].includes(f.status)) return '';
    if (r.verdict && r.verdict.task === r.reviewTask) return `ended:${r.reviewTask}:${r.verdict.status}`;
    const rv = this.read(r.reviewTask); return !rv ? `gone:${r.reviewTask}` : !['new', 'working'].includes(rv.status) ? `${rv.status}:${r.reviewTask}` : '';
  }
  // A follow-up an office restart cut off (the office writes it again).
  fixCut(t) { const r = this.rec(t.id), f = r && r.fix && this.read(r.fix); return r && r.fixText && this.cut(r.fix) && !(f && ['new', 'working', 'done'].includes(f.status)) ? `cut:${r.fix}` : ''; }
  goOn(t) {
    if (this.damagedWait.has(t.id) && !this.corrupt()) { this.damagedWait.delete(t.id); return `records:${t.id}:${Date.now()}`; } // the records can be read again
    return this.reviewGone(t) || this.fixCut(t);
  }
  // What a checking task waits for in the review gate, for the board ('' when nothing of it).
  reasonOf(t, nameOf) {
    if (this.damagedWait.has(t.id) && this.corrupt()) return DAMAGED;
    const r = this.rec(t.id); if (!r) return '';
    if (r.open) return r.open;
    if (r.wait === 'boss') return `Waiting for the boss: not passed after ${Number(r.round) || 0} rounds`;
    const rv = r.reviewTask && !r.verdict && this.read(r.reviewTask);
    if (rv && ['new', 'working'].includes(rv.status)) return `Waiting for ${rv.staff ? nameOf(rv.staff) : `the next free ${rv.role || 'reviewer'}`} to review`;
    const f = r.why === 'review' && r.fix && this.read(r.fix);
    return f && ['new', 'working'].includes(f.status) ? `Waiting for ${nameOf(f.staff)} to fix (round ${Number(r.round) || 0})` : '';
  }
  // What the follow-up a checking task waits for fixes ('tests' or 'merge'), its round, and the line when it did not finish.
  fixWhat(t) { const r = this.rec(t.id); return r && r.why === 'tests' ? 'tests' : 'merge'; }
  roundOf(t) { const r = this.rec(t.id); return r ? Number(r.round) || 0 : 0; }
  fixGone(id) { return gone(this.rec(id)); }
  // Remove a worktree, unless another live task still uses it, or the folders are not what the office made.
  drop(r, id) {
    if (!there(r.wt) || !this.rootReady() || !this.repoOk(r.repo)) return;
    const reg = this.load(), wt = key(r.wt);
    if (this.tasks && this.tasks.list().some((x) => x.id !== id && LIVE.includes(x.status) && this.wtOf(x, reg) === wt)) return;
    R.removeWorktree(r.repo, r.wt, this.root);
  }

  // Leftovers saved, then the worktree removed (also when it was left on another branch: its commits stay on that branch).
  saveAndDrop(r, id) {
    if (!there(r.wt) || !this.rootReady() || !this.repoOk(r.repo)) return;
    const c = R.commitAll(r.repo, r.wt, r.branch, this.root, WIP);
    if (c.ok || /^The work is on branch /.test(c.err)) this.drop(r, id);
  }
  // A conflict follow-up ended: when its task is over (the boss stopped it meanwhile), its worktree goes now.
  release(id) { const t = this.read(id), r = this.rec(id); if (t && r && !LIVE.includes(t.status)) this.saveAndDrop(r, id); }
  // A checking task waiting on a conflict follow-up that is gone or ended another way: why it cannot go on, or ''.
  stuck(t) {
    const r = this.rec(t.id); if (!r || !r.fix || this.fixCut(t)) return '';
    const f = this.read(r.fix);
    return !f || ['failed', 'stopped'].includes(f.status) ? gone(r) : '';
  }
  // The id of the conflict follow-up a checking task is waiting for, or ''.
  waitingFix(t) { const r = this.rec(t.id), f = r && r.fix && this.read(r.fix); return f && ['new', 'working'].includes(f.status) ? f.id : ''; }
  // The boss stops a checking task: its follow-up is cancelled, leftovers saved, the worktree removed; the branch stays.
  stopCheck(t) {
    const r = this.rec(t.id);
    if (!r) return { ok: true, note: 'Stopped by the boss while the office was finishing it.' };
    const f = r.fix && this.read(r.fix), rv = r.reviewTask && this.read(r.reviewTask);
    if (f && ['new', 'working'].includes(f.status) && this.tasks) this.tasks.stop(f.id);
    if (rv && ['new', 'working'].includes(rv.status) && this.tasks) this.tasks.stop(rv.id); // its review is no longer needed
    if (r.wait === 'boss' && r.roundsApproval) { // its card waiting for the boss is closed (as stopped)
      try { if (O.getApproval(this.dir, r.roundsApproval).status === 'pending') O.decideApproval(this.dir, r.roundsApproval, 'stop'); } catch { /* gone */ }
      const cur = { ...r }; delete cur.wait; this.setRec(t.id, cur);
    }
    if (!f || f.status !== 'working') this.saveAndDrop(r, t.id); // a running follow-up is stopped first; release() removes the worktree when it has ended
    return { ok: true, note: STOPPED(r.branch) };
  }


  // ---- Pushing a finished branch to origin, only after the boss says so.
  // The office's own record is .office/pushes.json { <job or task id>: { kind, project, repo, branch, base, sha, target, targetKey, state,
  // approval, approvals, offered, pushedSha, pushed: { at, ok, out } } }. state: waiting (a card is up), pushing, pushed, failed, rejected, blocked, noremote.
  // Staff can write the approval file, the job and the task: none of them is read for a decision or for what the card shows.
  // target is the address without any name or password; targetKey is a hash of the real one (to see that it did not change).
  // A keyed hash (the office key) of an address: to see that it did not change, without keeping a name or password in any file.
  urlKey(u) { let k = ''; try { k = String((this.loadCfg() || {}).key || ''); } catch { k = ''; } return crypto.createHmac('sha256', k).update(String(u)).digest('hex'); }
  // The record file is there but cannot be read: nothing is asked, decided or pushed until it is put right (a missing file is just empty).
  pushCorrupt() {
    let t; try { t = fs.readFileSync(this.pushFile, 'utf8'); } catch (e) { return e.code !== 'ENOENT'; }
    try { const j = JSON.parse(t); return !(j && typeof j === 'object' && !Array.isArray(j)); } catch { return true; }
  }
  pushLoad() { try { const j = JSON.parse(fs.readFileSync(this.pushFile, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } }
  pushSave(all) {
    if (this.pushCorrupt()) throw new Error('The push record is damaged.');
    fs.mkdirSync(path.dirname(this.pushFile), { recursive: true });
    const tmp = `${this.pushFile}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(all, null, 2)); fs.renameSync(tmp, this.pushFile);
  }
  pushRec(id) { const r = FILE_ID.test(String(id)) ? this.pushLoad()[id] : null; return r && typeof r === 'object' && r.repo && r.branch === `office/${id}` ? r : null; }
  pushSet(id, patch) { const all = this.pushLoad(); all[id] = { ...all[id], ...patch }; this.pushSave(all); return all[id]; }
  // A push approval the office made: the job or task it is for, or ''.
  pushOfApproval(aid) {
    const all = this.pushLoad();
    return Object.keys(all).find((id) => FILE_ID.test(id) && this.pushRec(id) && (all[id].approval === aid || (Array.isArray(all[id].approvals) && all[id].approvals.includes(aid)))) || '';
  }
  pushPending(r) { try { return !!r.approval && O.getApproval(this.dir, r.approval).status === 'pending'; } catch { return false; } }
  // The boss can still decide this card.
  pushWaits(id, aid) { const r = this.pushRec(id); return !!r && r.state === 'waiting' && r.approval === aid; }
  // What the dashboard shows of a job's or task's push ({ state, sha, target, pushed }), or null.
  pushInfo(id) { const r = this.pushRec(id); return r ? { state: r.state, sha: r.sha, target: r.target, targets: r.targets, branch: r.branch, ...(r.pushed ? { pushed: r.pushed } : {}) } : null; }
  pushHead(repo, branch) { const x = R.git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]); return x.ok ? x.out : ''; }
  // The project's repo is still the one the office recorded (the boss's link did not move), and fit for git.
  pushRepoOk(r) {
    const pr = projectRepo(this.dir, r.project);
    return pr.how !== 'none' && !pr.why && key(pr.repo) === key(r.repo) && this.repoOk(r.repo);
  }
  // The card the boss sees, built now from the office's record and git (never from the approval file).
  pushText(id, r) {
    let stat = ''; try { stat = R.diffStat(r.repo, r.base, r.sha); } catch { stat = ''; }
    const n = SHA.test(r.base || '') ? R.git(r.repo, ['rev-list', '--count', `${r.base}..${r.sha}`]) : null;
    const live = R.pushTargets(r.repo), head = this.pushHead(r.repo, r.branch), origin = R.hasRemote(r.repo, 'origin');
    return { action: `Push branch ${r.branch} to origin`, project: r.project || '',
      details: [...(r.project ? [`Project: ${r.project}`] : []), ...(live.ok ? live.urls.map((u) => `Pushes to: ${scrub(u)}`) : ['Pushes to: unknown']), `Branch: ${r.branch}`, ...(n && n.ok ? [`Since commit ${r.base.slice(0, 7)}: ${n.out} new commit${n.out === '1' ? '' : 's'}`] : []), '', 'Changes:', indent(stat || '(no changes to show)'),
        ...(!origin ? ['', 'There is no remote named origin any more. Approving will push nothing.'] : !this.sameTargets(live, r) ? ['', 'The push address changed after this card was made. Approving will push nothing.'] : []),
        ...(head !== r.sha ? ['', 'The branch changed after this card was made. Approving will push nothing.'] : []),
        '', APPROVE_PUSH, `To open a pull request afterwards: gh pr create --head ${r.branch}`].join('\n') };
  }
  // Every address recorded with the card is still, in the same order, where a push goes.
  sameTargets(live, r) { const keys = Array.isArray(r.targetKeys) ? r.targetKeys : []; return live.ok && live.urls.length === keys.length && live.urls.every((u, i) => this.urlKey(u) === keys[i]); }
  pushCard(id) { const r = this.pushRec(id); return r ? this.pushText(id, r) : null; }
  // The office's note about the push in the job's file or the task's file (## Push).
  pushNote(kind, id, text) {
    try {
      const f = kind === 'job' ? path.join(this.dir, 'jobs', `${id}.md`) : this.tasks.file(id);
      const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, md.setSection(fs.readFileSync(f, 'utf8'), 'Push', text)); fs.renameSync(tmp, f);
    } catch { /* file gone */ }
  }
  // A new card for a record (the old one is gone, or this is a new ask). Returns the record with its new approval.
  pushMakeCard(id, r) {
    const a = O.addApproval(this.dir, { from: 'Office', ...this.pushText(id, r), kind: 'push', ref: id }, { office: true, avoid: r.approval });
    return this.pushSet(id, { ...r, state: 'waiting', approval: a.id, approvals: [...(Array.isArray(r.approvals) ? r.approvals : []), a.id].slice(-20) });
  }
  // One card per finished job or small task, never a second one while one waits. A new one only when the branch is on a
  // commit the boss has not been asked about (again: asked for by the boss, whatever was offered before).
  // ctx: { kind: 'job' | 'task', repo, project, base }. Answers { ok, approval? , reason? }.
  pushOffer(id, ctx, again) {
    const branch = `office/${id}`, old = this.pushLoad()[id] || {};
    try {
      if (!this.software() || !FILE_ID.test(String(id))) return { ok: false, reason: '' };
      if (this.pushCorrupt()) { if (!this.told.has(' push-record')) { this.told.add(' push-record'); this.say('The office\'s record of pushes (.office/pushes.json) cannot be read. No push is asked for or made until it is put right.'); } return { ok: false, reason: 'The office\'s record of pushes cannot be read.' }; }
      this.told.delete(' push-record');
      const r0 = { ...ctx, branch };
      if (!this.pushRepoOk(r0)) return { ok: false, reason: PROJECT_MOVED };
      const head = this.pushHead(ctx.repo, branch);
      if (!head) return { ok: false, reason: `The branch ${branch} is not in the project folder.` };
      if (!R.hasRemote(ctx.repo, 'origin')) { this.pushSet(id, { ...r0, sha: head, state: 'noremote' }); this.pushNote(ctx.kind, id, NO_ORIGIN(id)); return { ok: false, reason: NO_ORIGIN(id) }; }
      if (old.state === 'waiting' && this.pushPending(old)) return { ok: true, approval: old.approval };
      if (old.state === 'pushing') return { ok: false, reason: 'A push is running now.' };
      if (!again && old.offered === head) return { ok: false, reason: '' };
      if (old.pushed && old.pushed.ok && old.pushedSha === head) return { ok: false, reason: `The branch ${branch} is already on origin.` };
      const t = R.pushTargets(ctx.repo);
      if (!t.ok) return { ok: false, reason: `Could not read where origin pushes to: ${scrub(t.err)}` };
      const rec = this.pushMakeCard(id, { ...old, ...r0, sha: head, target: scrub(t.urls[0]), targets: t.urls.map(scrub), targetKeys: t.urls.map((u) => this.urlKey(u)), offered: head, state: 'waiting' });
      return { ok: true, approval: rec.approval };
    } catch (e) { return { ok: false, reason: `Could not ask for the push: ${scrub(e.message)}` }; }
  }
  // A job became done: its branch office/<job> (the office's own record of which project it lives in).
  offerJob(id, again) {
    if (!this.software() || !this.jobOf(id)) return { ok: false, reason: '' };
    const old = this.pushRec(id), made = Object.values(this.load()).find((r) => this.ok(r) && r.into === `office/${id}`), src = old || made;
    if (!src) return { ok: false, reason: 'The office has no record of where this job\'s branch is.' };
    const j = this.jobOf(id), base = this.baseFor(src.repo, `office/${id}`, (j && j.base) || (old && old.base));
    return this.pushOffer(id, { kind: 'job', repo: src.repo, project: src.project || '', base }, again);
  }
  // The commit a branch was cut from, as the office recorded it; an older record (none, or a branch name): where the branch
  // and the project's current head meet.
  baseFor(repo, branch, sha) {
    if (SHA.test(String(sha || '')) && R.git(repo, ['merge-base', '--is-ancestor', sha, `refs/heads/${branch}`]).ok) return sha;
    const m = R.git(repo, ['merge-base', `refs/heads/${branch}`, 'HEAD']); return m.ok ? m.out : 'HEAD';
  }
  // A small-job coding task became done: its branch office/<task> stays for the boss.
  offerTask(t, again) {
    const r = this.rec(t.id);
    if (!r || r.into || !this.owns(t)) return { ok: false, reason: '' };
    return this.pushOffer(t.id, { kind: 'task', repo: r.repo, project: r.project || '', base: this.baseFor(r.repo, r.branch, r.baseSha) }, again);
  }
  // The dashboard asks for a new push approval (after a failed, blocked or turned down push, or a changed branch) for a job or task id.
  // Answers { ok, approval? } or { ok: false, reason }; a card that is already waiting is the answer, never a second one.
  askPush(id) {
    const old = this.pushRec(id);
    if (old) return this.pushOffer(id, { kind: old.kind, repo: old.repo, project: old.project, base: this.baseFor(old.repo, old.branch, old.base) }, true);
    if (this.jobOf(id)) return this.offerJob(id, true);
    const r = this.rec(id), t = r && this.read(id);
    return t && !r.into && this.owns(t) ? this.offerTask(t, true) : { ok: false, reason: `The office has no record of a branch for "${id}".` };
  }
  // A waiting card that was deleted or edited (no longer pending) gets a fresh one.
  pushCards() {
    if (this.pushCorrupt()) return;
    for (const [id, r] of Object.entries(this.pushLoad())) {
      if (!FILE_ID.test(id) || !this.pushRec(id) || r.state !== 'waiting' || this.pushPending(r)) continue;
      try { this.pushMakeCard(id, r); } catch (e) { console.error(e); }
    }
  }
  // A push cut off by a restart: nobody knows how far it got.
  pushRecover() {
    if (this.pushCorrupt()) return;
    for (const [id, r] of Object.entries(this.pushLoad())) {
      if (!this.pushRec(id) || r.state !== 'pushing') continue;
      const out = 'The office was restarted while the push ran. Check origin, then ask for the push again.';
      this.pushSet(id, { state: 'failed', pushed: { at: new Date().toISOString(), ok: false, out } });
      this.pushNote(r.kind, id, out);
    }
  }
  // The boss decides a push card (only through the decide route). Throws 409 when this card is not the one waiting.
  // Answers { approval, done }: done is a promise of the result ({ ok, text } or null when turned down); nothing waits on it.
  decidePush(id, aid, decision, note) {
    if (!this.pushWaits(id, aid)) throw new O.OfficeError('That push is no longer waiting for this decision.', 409);
    const approval = O.decideApproval(this.dir, aid, decision, note), r = this.pushRec(id);
    if (decision !== 'approved') {
      this.pushSet(id, { state: 'rejected' });
      this.tell(`The boss said no to pushing ${r.branch}. Nothing was pushed. The branch is still in the project folder.`, { kind: 'activity' });
      return { approval, done: Promise.resolve(null) };
    }
    this.pushSet(id, { state: 'pushing' });
    return { approval, done: this.runPush(id).catch((e) => ({ ok: false, text: scrub(e.message) })) };
  }
  // Right before the push, everything is looked at again: the office's record against the project and git as they are now.
  async runPush(id) {
    const r = this.pushRec(id);
    let state = 'failed', ok = false, out = '', note = '';
    try {
      const live = this.pushRepoOk(r) ? R.pushTargets(r.repo) : null;
      if (!live) { out = PROJECT_MOVED; state = 'blocked'; }
      else if (!R.hasRemote(r.repo, 'origin')) { out = NO_ORIGIN(id); state = 'noremote'; }
      else if (!this.sameTargets(live, r)) { out = TARGET_CHANGED; state = 'blocked'; }
      else if (this.pushHead(r.repo, r.branch) !== r.sha) { out = BRANCH_MOVED; state = 'blocked'; }
      else {
        const res = await R.pushAsync(r.repo, r.branch, r.sha);
        ok = res.ok; out = scrub([res.err, res.out].filter(Boolean).join('\n')).slice(0, 1500); state = ok ? 'pushed' : 'failed';
      }
    } catch (e) { out = `The push did not run: ${scrub(e.message)}`.slice(0, 1500); }
    note = ok ? `Pushed ${r.branch} to origin (${(r.targets || [r.target]).join(', ')}).${out ? `\n\n${fence(out)}` : ''}` : ['blocked', 'noremote'].includes(state) ? out : `The push of ${r.branch} did not work.\n\n${fence(out)}`;
    this.pushSet(id, { state, pushed: { at: new Date().toISOString(), ok, out }, ...(ok ? { pushedSha: r.sha } : {}) });
    this.pushNote(r.kind, id, note);
    const first = out.split('\n').find((l) => l.trim()) || 'no message from git';
    const text = ok ? `Pushed ${r.branch} to origin.` : ['blocked', 'noremote'].includes(state) ? out : `The push of ${r.branch} did not work: ${first}`;
    this.tell(text, { kind: ok ? 'activity' : 'error', wake: `The boss approved pushing the branch ${r.branch} to origin. ${ok ? 'It worked.' : `It did not happen: ${first}`} Tell the boss in a few short lines.` });
    return { ok, text };
  }

  // A task whose work a follow-up or a Run again goes on with: a small task that is done (its branch is never merged), or one
  // a restart cut off; its branch is still there and not merged into the job's branch.
  lineOpen(t, r) {
    if (!(t.status === 'done' && !r.into) && !['yes', 'rerun'].includes(t.interrupted)) return false;
    if (!R.branchExists(r.repo, r.branch)) return false;
    return !r.into || !R.git(r.repo, ['merge-base', '--is-ancestor', `refs/heads/${r.branch}`, `refs/heads/${r.into}`]).ok;
  }
  // Start-up: worktrees of tasks that are over (or gone) are removed, leftovers saved first; tasks left checking finish.
  // Records of tasks that are over and whose worktree is gone are dropped.
  recover() {
    killRecorded(this.ledger, this.checkMs + 5 * 60 * 1000); // checks an office that died left running
    try { this.moveServed(); } catch { /* looked at again next start */ }
    try { this.pushRecover(); } catch { /* looked at again next start */ }
    if (!this.software() || !this.tasks) return;
    const damaged = this.corrupt(); // nothing is known: no worktree is removed, nothing is dropped; checking tasks hold
    const all = this.tasks.list(), reg = this.load(), byId = new Map(all.map((t) => [t.id, t]));
    const repos = new Set(Object.values(reg).filter((r) => this.ok(r)).map((r) => r.repo));
    for (const p of (() => { try { return fs.readdirSync(path.join(this.dir, 'projects')); } catch { return []; } })()) {
      const pr = projectRepo(this.dir, p); if (pr.how !== 'none' && !pr.why && R.isRepo(pr.repo)) repos.add(pr.repo);
    }
    for (const repo of [...repos]) if (!this.repoOk(repo)) repos.delete(repo);
    for (const repo of repos) R.dropMergeLeftovers(repo); // merge folders an office that died left registered
    const rootOk = !damaged && this.rootReady(); // a worktrees folder that is a link: no worktree is touched, nothing is pruned
    const kept = []; // worktrees whose work could not be saved: left in place
    if (rootOk) for (const repo of repos) R.prune(repo, this.root); // only the office's own registrations whose folder is gone
    const inUse = new Set(all.filter((t) => LIVE.includes(t.status)).map((t) => this.wtOf(t, reg)).filter(Boolean));
    for (const [id, r] of Object.entries(reg)) {
      if (!this.ok(r)) continue;
      if (!rootOk || inUse.has(key(r.wt)) || !there(r.wt) || !repos.has(r.repo)) continue;
      const c = R.commitAll(r.repo, r.wt, r.branch, this.root, WIP);
      const clean = () => { const st = R.git(r.wt, ['status', '--porcelain']); return st.ok && !st.out; };
      if (c.ok || (/^The work is on branch /.test(c.err) && clean())) R.removeWorktree(r.repo, r.wt, this.root); // a switched branch keeps its commits on that branch; uncommitted work stays
      else kept.push(r.wt);
    }
    for (const repo of rootOk ? repos : []) { // office worktrees the record does not know (it was lost): tasks that are over, their work saved first
      for (const w of R.listWorktrees(repo)) {
        const id = w.branch.startsWith('office/') ? w.branch.slice(7) : '';
        if (!id || inUse.has(key(w.dir)) || key(w.dir) !== key(path.join(this.root, id))) continue;
        const t = byId.get(id); if (t && LIVE.includes(t.status)) continue;
        if (R.commitAll(repo, w.dir, w.branch, this.root, WIP).ok) R.removeWorktree(repo, w.dir, this.root); else kept.push(w.dir);
      }
    }
    if (kept.length) this.say(`The office could not save the work left in ${kept.join(', ')}, so ${kept.length === 1 ? 'that folder was' : 'those folders were'} left as ${kept.length === 1 ? 'it is' : 'they are'}.`);
    let dirty = false;
    for (const [id, r] of damaged ? [] : Object.entries(reg)) {
      const t = byId.get(id);
      if (t && this.ok(r) && repos.has(r.repo) && this.lineOpen(t, r)) continue; // its line of work goes on from its branch (a follow-up, or Run again)
      if (!t || (!LIVE.includes(t.status) && !(this.ok(r) && there(r.wt)))) { delete reg[id]; dirty = true; }
    }
    if (dirty) this.save(reg);
    for (const t of all) if (t.status === 'checking') this.tasks.check(t.id);
  }
}

Gates.runCheck = runCheck;

module.exports = { Gates, projectRepo, runCheck, keepTail, verdict, NOT_READY, NOT_READY_TASK, NO_REPO, NO_PROJECT, IN_PLACE, CODE_BAD, ROOT_BAD, CLASH, MAX_ROUNDS };
