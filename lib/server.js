// The office server: serves the dashboard and a small local API over the office files.
// Listens on 127.0.0.1 only. Every API call needs the office key (from office.json).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const O = require('./office');
const { repairSettings } = require('./generate');
const { Status } = require('./status');
const { Chats, access, chatEnv, mcpFor, resolveClaude } = require('./chat');
const { Tasks } = require('./tasks');
const { Jobs, doneText } = require('./jobs');
const { Gates } = require('./gates');
const { Usage } = require('./usage');
const DocTools = require('./doctools');

const DASH = path.join(__dirname, '..', 'dashboard');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };

// Open a file or folder the way a double-click would (resolveOpen already checked it).
// In WSL the boss sits at Windows: open it with Windows Explorer (its Windows apps), not a Linux app.
const isWsl = () => { try { return process.platform === 'linux' && /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch { return false; } };
function openOnComputer({ path: f, how }) {
  const { spawn, execFileSync } = require('child_process');
  const win = process.platform === 'win32', mac = process.platform === 'darwin';
  let wsl = null;
  if (!win && !mac && isWsl()) { try { wsl = execFileSync('wslpath', ['-w', f], { encoding: 'utf8' }).trim(); } catch { /* no wslpath: fall back */ } }
  const [cmd, args, extra] = win ? ['explorer.exe', [how === 'reveal' ? `/select,"${f}"` : `"${f}"`], { windowsVerbatimArguments: true }]
    : mac ? ['open', how === 'reveal' ? ['-R', f] : [f]]
    : wsl ? ['explorer.exe', [how === 'reveal' ? `/select,${wsl}` : wsl]]
    : ['xdg-open', [how === 'reveal' ? path.dirname(f) : f]];
  try { const c = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: false, ...(extra || {}) }); c.on('error', () => {}); c.unref(); } catch { /* nothing to open with */ }
  return { ok: true, how };
}

// A software office made before worktrees existed: its .gitignore gains the worktrees/ line (only when the file is there and lacks it).
function ensureIgnored(dir) {
  if (O.loadCfg(dir).type !== 'software') return;
  const f = path.join(dir, '.gitignore');
  let text; try { text = fs.readFileSync(f, 'utf8'); } catch { return; }
  if (!/^\/?worktrees\/?\s*$/m.test(text)) fs.writeFileSync(f, `${text}${text && !text.endsWith('\n') ? '\n' : ''}worktrees/\n`);
}

function createServer(dir) {
  const cfg = O.loadCfg(dir);
  const key = String(cfg.key || '');
  let port = 0; // set once listening
  const clients = new Set();

  const broadcast = (ev, data) => { const m = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(m); };
  // plan limits and tokens, from every run (told to the page at most twice a second)
  let usageTimer = null;
  const usage = new Usage(dir, () => { if (!usageTimer) usageTimer = setTimeout(() => { usageTimer = null; broadcast('usage', usage.summary()); }, 500); });
  const onUsage = (j, who, kind, id) => usage.see(j, who, kind, id);
  const chats = new Chats(dir, {
    onMessage: (id, msg) => broadcast('chat', { id, msg }),
    onState: (id, running) => broadcast('chatstate', { id, running }),
    onLive: (id, live) => broadcast('chatlive', { id, ...live }),
    loadCfg: () => O.loadCfg(dir), onUsage,
  });
  // staff tasks run on their own; the PA hears when they end
  const logEvent = (e) => { try { fs.appendFileSync(path.join(dir, '.office', 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n'); } catch { /* no .office */ } };
  const staffName = (id) => (O.loadCfg(dir).staff.find((s) => s.id === id) || {}).name || id;
  // jobs: the boss's OK on a plan lives in .office/jobs.json; job files only carry the plan
  // done/total: the plan's own tasks only (not the reviews and follow-ups the office wrote for them)
  const jobSummary = (given) => { const list = jobs.list(); if (!list.length) return []; const all = given || tasks.list(); return list.map((j) => { const ts = jobs.plan(j.id, all); const push = gates.pushInfo(j.id); return { ...j, done: ts.filter((t) => jobs.met(t, all)).length, total: ts.length, ...(push ? { push } : {}) }; }); };
  const jobs = new Jobs(dir, { office: () => gates.served(), reruns: () => tasks.reruns(), onChange: (job) => { if (job && job.status === 'approved') gates.jobApproved(job.id); if (job && job.status === 'done') { try { gates.offerJob(job.id); } catch (e) { console.error(e); } } broadcast('jobs', jobSummary()); } });
  // coding tasks in a software office: a branch each, merged into the job's branch by the office (lib/gates.js)
  const gates = new Gates({ dir, loadCfg: () => O.loadCfg(dir), jobOf: (id) => jobs.get(id), onJobBranch: (id, sha) => jobs.setBase(id, sha), say: (text) => chats.add('pa', { from: 'system', kind: 'error', text }),
    // a push the boss approved (or turned down): a line in the manager's chat, and (wake) one manager run so the lead tells the boss
    tell: (text, { kind = 'activity', wake = '' } = {}) => { chats.add('pa', { from: 'system', kind, text }); if (wake) chats.notify('pa', `[Office update, not from the boss] ${wake}`); } });
  // A stopped job is final: a task written for it later is stopped, and the lead is told once per job (not for the tasks a stop or a rejection itself ends).
  const finalTold = new Set(), hush = new Set();
  const onJobStopped = (id) => {
    if (hush.has(id) || finalTold.has(id)) return;
    finalTold.add(id);
    const text = `Job ${id} was stopped. Its tasks will not run. Write a new job with a new id.`;
    chats.add('pa', { from: 'system', kind: 'error', text });
    chats.notify('pa', `[Office update, not from the boss] ${text}`);
  };
  const tasks = new Tasks(dir, {
    jobOf: (t) => jobs.get(t.job), gates, onJobStopped,
    access: (id, opts) => access(dir, id, opts), claude: resolveClaude, env: chatEnv, mcp: (cfg, id) => mcpFor(dir, cfg, id), loadCfg: () => O.loadCfg(dir), onUsage,
    onStart: (t) => {
      logEvent({ ev: 'TaskStart', aid: `task:${t.id}`, staff: t.staff, task: t.title });
      const asker = t.from !== 'pa' ? staffName(t.from) : '';
      // the PA always sees it; a staff who asked sees it in their own chat too
      chats.add('pa', { from: 'system', kind: 'activity', staff: t.staff, task: t.id, text: asker ? `${asker} asked ${t.name}: ${t.title}` : `${t.name} started: ${t.title}` });
      if (asker) chats.add(t.from, { from: 'system', kind: 'activity', staff: t.staff, task: t.id, text: `${t.name} started: ${t.title}` });
      if (t.job) jobs.settle(t.job, tasks.list());
      broadcast('tasks', tasks.active());
    },
    onStep: (x) => broadcast('taskstep', x),
    onStage: () => broadcast('tasks', tasks.active()), // Testing, In review, Merging: the page asks again for the list
    // a waiting task's need was stopped or failed: say so in the manager's chat (no Claude run; the need's own end woke the manager)
    onBlocked: (t, ids) => {
      const need = (id) => tasks.read(id) || {}, first = need(ids[0]);
      const more = ids.length > 1 ? ` and ${ids.length - 1} more` : '';
      const who = t.staff ? `${staffName(t.staff)}'s task "${t.title || t.id}"` : `A task for the next free ${t.role} ("${t.title || t.id}")`;
      chats.add('pa', { from: 'system', kind: 'error', task: t.id, text: `${who} is waiting for a task that ${first.status === 'failed' ? 'failed' : 'was stopped'} ("${first.title || ids[0]}")${more}. Press Run again on its row in the work board, or stop the waiting one.` });
      broadcast('tasks', tasks.active());
    },
    onEnd: (t, result) => {
      logEvent({ ev: 'TaskEnd', aid: `task:${t.id}`, staff: t.staff });
      const word = { done: 'finished', failed: 'could not finish', stopped: 'stopped' }[t.status] || t.status;
      const to = t.from && t.from !== 'pa' && O.loadCfg(dir).staff.some((s) => s.id === t.from) ? t.from : 'pa';
      const line = (text) => ({ from: 'system', kind: t.status === 'failed' ? 'error' : 'activity', done: t.status === 'done', staff: t.staff, task: t.id, text });
      chats.add('pa', line(to === 'pa' ? `${t.name || t.staff} ${word}: ${t.title || t.id}` : `${t.name || t.staff} ${t.status === 'done' ? 'answered' : word} ${staffName(to)}: ${t.title || t.id}`));
      if (to !== 'pa') chats.add(to, line(`${t.name || t.staff} ${word}: ${t.title || t.id}`));
      const job = t.job ? jobs.get(t.job) : null; // a task of a job: the manager is woken only by a failure, or when the job is done or stopped
      const was = job && job.status, now = job ? (jobs.settle(t.job, tasks.list()) || was) : '';
      broadcast('tasks', tasks.active());
      if (t.status === 'done' && !t.job) { try { gates.offerTask(t); } catch (e) { console.error(e); } } // a small task's branch: one push card, if origin exists
      if (t.status === 'stopped') return;
      if (job && now !== was && ['done', 'stopped'].includes(now)) chats.notify('pa', doneText(job, now, jobs.plan(job.id, tasks.list()).reverse(), staffName)); // whoever asked
      if (t.office === true) return; // the office's own review or fix follow-up: the task it serves reports when it ends
      if (job && to === 'pa' && t.status !== 'failed') return;
      const waits = t.status === 'failed' ? tasks.board().waiting.filter((w) => w.waitingFor.includes(t.id)).map((w) => w.id).sort() : [];
      const retry = waits.length && to === 'pa' ? `\nWaiting for this task: ${waits.join(', ')}. To retry, write the new task with again: ${t.id}.` : '';
      chats.notify(to, `[Office update, not from the boss] ${t.name || t.staff} ${word} ${to === 'pa' ? 'task' : 'your request'} ${t.id} ("${t.title || ''}").\n${t.status === 'done' ? 'Their answer / report' : 'What went wrong'}:\n${String(result || '').slice(0, 4000)}\n\n${to === 'pa' ? 'Check it, then tell the boss in a few short lines what is done and what is next. If more work is needed, hand it out with a task file.' : 'Tell the boss what they said, in a few short lines.'}${retry}`);
    },
  });
  gates.tasks = tasks;
  // A planned job with tasks gets one plan approval (or starts at once when plans are set to start without asking).
  // The approval's id is recorded in .office/jobs.json: only that id, decided through the route, can start the job.
  const planLine = (t) => `- ${t.staff ? staffName(t.staff) : `any ${t.role}`}: ${t.title.slice(0, 100)}${tasks.needsOf(t).length ? `, after ${tasks.needsOf(t).join(', ')}` : ''}`.slice(0, 200);
  // The plan card's text, built from the job and its task files (never read back from the approval file, which staff can write).
  function planText(job, all = tasks.list()) {
    const sorted = jobs.plan(job.id, all).sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
    const lines = sorted.length ? [...sorted.slice(0, 50).map(planLine), ...(sorted.length > 50 ? [`and ${sorted.length - 50} more`] : [])] : ['No tasks yet.'];
    return { action: `Start the job "${job.title}"`, details: [...(job.project ? [`Project: ${job.project}`, ''] : []), ...lines, '', 'Approve starts the work. Reject stops the job.'].join('\n') };
  }
  // A rounds card (a task that has not passed its gates) is built live too, from the office's record in .office/gates.json.
  // ctx: { all } shared by the cards of one list call (the task files are read once, and only for a plan card).
  const card = (a, ctx = {}) => {
    // only the fields the office sets (a tool: or input: line a staff adds to the file is not shown)
    const tid = gates.taskOfApproval(a.id), rc = tid && gates.roundsCard(tid);
    if (rc) return { id: a.id, kind: a.kind, ref: a.ref, from: 'Office', status: a.status, created: a.created, decided: a.decided, ...rc };
    const pid = gates.pushOfApproval(a.id), pc = pid && gates.pushCard(pid); // a push card too: the project, branch, address and changes now
    if (pc) return { id: a.id, kind: a.kind, ref: a.ref, from: 'Office', status: a.status, created: a.created, decided: a.decided, ...pc };
    const id = jobs.jobOfApproval(a.id), job = id && jobs.get(id); if (!job) return a;
    if (!ctx.all) ctx.all = tasks.list();
    return { ...a, ...planText(job, ctx.all), from: 'Office', project: job.project }; // the project as the office recorded it, never the file's
  };
  const roundsCards = () => { try { gates.roundsCards(); } catch (e) { console.error(e); }
    try { gates.pushCards(); } catch (e) { console.error(e); } }; // a deleted or tampered rounds card is made again
  // jobs.sync(), then the office's own pending plan card of a job whose file is gone is removed too
  function syncJobs() {
    for (const d of jobs.sync().dropped) {
      if (!/^[\w.-]+$/.test(d.planApproval)) continue;
      try { if (O.getApproval(dir, d.planApproval).status === 'pending') fs.unlinkSync(path.join(dir, 'approvals', `${d.planApproval}.md`)); } catch { /* already gone */ }
    }
  }
  // A planned job with tasks gets one plan approval (or starts at once when plans are set to start without asking).
  // The approval's id is recorded in .office/jobs.json: only that id, decided through the route, can start the job.
  function planJobs(given) {
    const list = jobs.list(); if (!list.length) return; // no jobs (every business office): no task is read
    const all = given || tasks.list(), auto = O.loadCfg(dir).autoApprovePlans === true;
    for (const job of list) {
      if (job.status !== 'planned' || !all.some((t) => t.job === job.id)) continue;
      const rec = jobs.planApproval(job.id);
      let live = false; try { live = !!rec && O.getApproval(dir, rec).status === 'pending'; } catch { /* file gone */ }
      if (live) continue; // the boss decides a card that is already waiting; a deleted or tampered one is made again
      if (gates.planHold(job.id)) continue; // its id is already a task's branch: it stays planned (said once)
      if (auto) { jobs.setStatus(job.id, 'approved'); chats.add('pa', { from: 'system', kind: 'activity', text: `Started the job "${job.title}" (plans are set to start without asking).` }); continue; }
      const a = O.addApproval(dir, { from: 'Office', ...planText(job, all), project: job.project, kind: 'plan', ref: job.id }, { office: true, avoid: rec });
      jobs.setPlanApproval(job.id, a.id);
    }
  }

  // tasks a restart cut off: tell the boss (no Claude run needed), they can run them again from the work board
  const cut = tasks.recover();
  if (cut.length) {
    const short = (x) => (x.length > 60 ? `${x.slice(0, 57)}...` : x);
    const who = cut.map((t) => `${staffName(t.staff)}: ${short(t.title || t.id)}`).join('; ');
    chats.add('pa', { from: 'system', kind: 'error', text: `The office was restarted while ${cut.length === 1 ? 'a task was' : `${cut.length} tasks were`} running (${who}). Run ${cut.length === 1 ? 'it' : 'them'} again from the work board, top left of the Office.` });
  }

  // older offices trusted the "linked:" lines in project files: keep them once as the boss's own, and say so
  const adopted = O.adoptProjectLinks(dir);
  if (adopted.length) {
    repairSettings(dir);
    chats.add('pa', { from: 'system', kind: 'activity', text: `Project links are now set only on the Projects page. Kept as they were: ${adopted.join(', ')}.` });
  }

  const taskId = (id) => { if (!/^[\w.-]+$/.test(id) || !tasks.list().some((t) => t.id === id)) throw new O.OfficeError('No such task', 404); return id; };
  const onlySoftware = () => { if (O.loadCfg(dir).type !== 'software') throw new O.OfficeError('Jobs and branches are for software offices.'); };
  const jobId = (id) => { onlySoftware(); const j = /^[\w.-]+$/.test(id) && jobs.get(id); if (!j) throw new O.OfficeError('No such job', 404); return j; };
  // A new push card for the boss to decide (after a no, or a push that did not work): the card that waits, or why not.
  const askPush = (id) => { const r = gates.askPush(id); if (!r.ok) throw new O.OfficeError(r.reason || 'There is nothing to push yet.', 409); return { ok: true, approval: r.approval }; };
  const chatId = (id) => {
    if (id === 'pa' || O.loadCfg(dir).staff.some((s) => s.id === id)) return id;
    throw new O.OfficeError('No such person to chat with', 404);
  };

  // ---- live status (who is working), from the hooks' event log and pending approvals
  const status = new Status(dir);
  let lastStatus = '';
  function computeStatus() {
    status.readNew();
    const c = O.loadCfg(dir);
    const people = [{ id: 'pa' }, ...c.staff.map((s) => ({ id: s.id }))];
    const pendingFrom = new Set(O.listApprovals(dir).filter((a) => a.status === 'pending').map((a) => a.from));
    return status.snapshot(people, pendingFrom);
  }
  function pushStatus(force) {
    let snap;
    try { snap = computeStatus(); } catch { return; }
    const json = JSON.stringify(snap);
    if (!force && json === lastStatus) return;
    lastStatus = json;
    for (const c of clients) c.write(`event: status\ndata: ${json}\n\n`);
  }

  const sameKey = (k) => typeof k === 'string' && k.length === key.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(key));
  const hostOk = (req) => [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(String(req.headers.host || '').toLowerCase());
  const originOk = (req) => !req.headers.origin || [`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(req.headers.origin);

  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const readBody = (req, limit = 1e6) => new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > limit) { reject(new O.OfficeError('Too big', 413)); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new O.OfficeError('Body must be JSON')); } });
  });

  // ---- API routes: [method, pattern, handler(params, body)]
  const team = (r) => { tasks.scan(); return r; }; // the team changed: waiting tasks look again now (the file watch can miss office.json)
  const R = [
    ['GET', /^\/api\/office$/, () => O.info(dir)],
    ['GET', /^\/api\/staff$/, () => O.listStaff(dir)],
    ['POST', /^\/api\/staff$/, (m, b) => team(O.addStaff(dir, b))],
    ['GET', /^\/api\/staff\/([^/]+)$/, (m) => O.getStaff(dir, m[1])],
    ['PUT', /^\/api\/staff\/([^/]+)$/, (m, b) => O.updateStaff(dir, m[1], b)],
    ['POST', /^\/api\/staff\/([^/]+)\/archive$/, (m) => team(O.archiveStaff(dir, m[1]))],
    ['POST', /^\/api\/staff\/([^/]+)\/reactivate$/, (m) => team(O.reactivateStaff(dir, m[1]))],
    ['POST', /^\/api\/staff\/([^/]+)\/delete$/, (m, b) => team(O.deleteStaff(dir, m[1], b.confirm))],
    ['GET', /^\/api\/projects$/, () => O.listProjects(dir)],
    ['POST', /^\/api\/projects$/, (m, b) => O.createProject(dir, b)],
    ['GET', /^\/api\/projects\/([^/]+)$/, (m) => O.getProject(dir, m[1])],
    ['PUT', /^\/api\/projects\/([^/]+)$/, (m, b) => O.updateProject(dir, m[1], b)],
    ['POST', /^\/api\/projects\/([^/]+)\/notes$/, (m, b) => O.addProjectNote(dir, m[1], b.note)],
    ['GET', /^\/api\/inbox$/, () => O.listInbox(dir)],
    ['POST', /^\/api\/inbox$/, (m, b) => O.addInbox(dir, b)],
    ['PUT', /^\/api\/inbox\/([^/]+)$/, (m, b) => O.updateInbox(dir, m[1], b)],
    ['GET', /^\/api\/approvals$/, () => { const damaged = O.damagedRecords(dir), ctx = {}, list = O.listApprovals(dir).map((a) => card(a, ctx)); return damaged ? { damaged, approvals: list } : list; }], // damaged: the name of an office record file that cannot be read (the page says so)
    ['POST', /^\/api\/approvals$/, (m, b) => O.addApproval(dir, b)],
    ['GET', /^\/api\/approvals\/([^/]+)$/, (m) => card(O.getApproval(dir, m[1]))],
    ['POST', /^\/api\/approvals\/([^/]+)\/decide$/, (m, b) => {
      const bad = O.damagedRecords(dir); // fail closed: with a damaged record the office cannot tell its own cards from staff-written ones
      if (bad) throw new O.OfficeError(`The office's records are damaged (${bad}). Nothing was decided. Restore the file or delete it, then try again.`, 409);
      const rt = gates.taskOfApproval(m[1]); // only a rounds approval the office recorded for a task
      if (rt) {
        if (!['accept', 'again', 'stop'].includes(b.decision)) throw new O.OfficeError('Choose accept, again or stop.');
        if (!gates.waitsFor(rt, m[1])) throw new O.OfficeError('That task is no longer waiting for this decision.', 409);
        const a = card(O.decideApproval(dir, m[1], b.decision, b.note));
        gates.decided(rt, b.decision);
        const what = { accept: 'accepted it as it is', again: 'gave it one more round', stop: 'stopped it' }[b.decision];
        chats.add('pa', { from: 'system', kind: 'activity', task: rt, text: `The boss ${what}: ${a.action}.` });
        return a;
      }
      const pushId = gates.pushOfApproval(m[1]); // only a push approval the office recorded (a branch goes to origin only through here)
      if (pushId) {
        if (!['approved', 'rejected'].includes(b.decision)) throw new O.OfficeError('Decision is approved or rejected');
        return card(gates.decidePush(pushId, m[1], b.decision, b.note).approval);
      }
      const planJob = jobs.jobOfApproval(m[1]), pj = planJob && jobs.get(planJob); // only an approval the office recorded for a planned job
      if (planJob && (!pj || pj.status !== 'planned')) throw new O.OfficeError('That plan is no longer waiting for an OK.', 409);
      const a = card(O.decideApproval(dir, m[1], b.decision, b.note));
      if (pj) {
        const note = String(b.note || '').trim();
        if (a.status === 'approved') {
          jobs.setStatus(pj.id, 'approved'); syncJobs(); tasks.scan();
          chats.add('pa', { from: 'system', kind: 'activity', text: `The boss approved the plan for "${pj.title}". The work has started.` });
        } else {
          jobs.setStatus(pj.id, 'stopped'); hush.add(pj.id); try { tasks.scan(); } finally { hush.delete(pj.id); }
          const text = `The boss rejected the plan for "${pj.title}".${note ? ` The boss said: ${note}` : ''}`;
          chats.add('pa', { from: 'system', kind: 'activity', text });
          chats.notify('pa', `[Office update, not from the boss] ${text}\nThe job is stopped for good: do not reuse its id. Acknowledge in one short line. If more work is wanted, write a new job with a new id.`);
        }
        return a;
      }
      const who = O.loadCfg(dir).staff.find((s) => s.id === a.from || s.name.toLowerCase() === String(a.from || '').toLowerCase());
      // An approved add-on action (send, pay): the staff who asked does it right away. The guard lets that exact call through once.
      let started = '';
      if (who && a.status === 'approved' && a.tool) {
        started = tasks.add(who.id, [`Do what the boss approved: ${a.action}`, '',
          `The boss approved this (approvals/${a.id}.md). Do it now: call ${a.tool} with exactly this input, nothing changed:`,
          a.input || '{}', ...(b.note ? ['', `The boss said: ${b.note}`] : []), '', 'Then report the result in one or two lines.'].join('\n'));
      }
      if (who) chats.notify('pa', `[Office update, not from the boss] The boss ${a.status} "${a.action}" (asked by ${who.name}).${b.note ? ` The boss said: ${b.note}` : ''}\n${started ? `${who.name} was started on it automatically: do not hand it out again. Acknowledge in one short line.` : 'If work was waiting for this, hand out the next step with a task file. Otherwise acknowledge in one short line.'}`);
      return a;
    }],
    ['GET', /^\/api\/actions$/, () => O.listActions(dir)],
    ['POST', /^\/api\/actions$/, (m, b) => O.setAction(dir, b)],
    ['GET', /^\/api\/usage$/, () => usage.summary()],
    ['GET', /^\/api\/run$/, () => O.runSettings(dir)],
    ['GET', /^\/api\/doctools$/, () => DocTools.status(dir)],
    ['POST', /^\/api\/doctools\/install$/, () => DocTools.ensure(dir, (st) => broadcast('doctools', st))],
    ['PUT', /^\/api\/manager$/, (m, b) => O.updateManager(dir, b)],
    ['PUT', /^\/api\/office$/, (m, b) => O.updateCompany(dir, b)],
    ['POST', /^\/api\/open$/, (m, b) => openOnComputer(O.resolveOpen(dir, b.path))],
    ['GET', /^\/api\/jobs$/, () => jobSummary()],
    ['GET', /^\/api\/tasks$/, () => { const b = tasks.board(), soft = O.loadCfg(dir).type === 'software'; // a small task's push (software offices only)
      return { active: tasks.active(), list: tasks.list().slice(0, 50).map((t) => { const push = soft && gates.pushInfo(t.id); return push ? { ...t, push } : t; }), interrupted: tasks.interrupted(), waiting: b.waiting, checking: b.checking, limit: tasks.limit() }; }],
    // the boss's buttons on a job row (software offices only; the id must be a job the office knows)
    ['POST', /^\/api\/jobs\/([^/]+)\/stop$/, (m) => {
      const job = jobId(m[1]);
      if (job.status === 'planned') throw new O.OfficeError('This job is waiting for your OK on its plan. Reject the plan instead.', 409);
      if (['done', 'stopped'].includes(job.status)) throw new O.OfficeError(`That job is already ${job.status}.`, 409);
      jobs.setStatus(job.id, 'stopped'); // first: nothing of it starts any more
      let stopped = 0, left = 0;
      for (const t of tasks.list().filter((x) => x.job === job.id)) { // running ones are killed, waiting ones cancelled, checking ones finished off (their follow-ups too)
        let cur; try { cur = tasks.read(t.id); } catch { continue; }
        if (!['new', 'working', 'checking'].includes(cur.status)) continue;
        if (tasks.stop(t.id).ok) stopped++; else left++;
      }
      hush.add(job.id); try { tasks.scan(); } finally { hush.delete(job.id); } broadcast('tasks', tasks.active());
      const text = `Job ${job.title} was stopped by the boss. ${stopped === 1 ? '1 task was' : `${stopped} tasks were`} stopped.${left ? ` ${left === 1 ? '1 task' : `${left} tasks`} could not be stopped yet.` : ''}`;
      chats.add('pa', { from: 'system', kind: 'activity', text });
      chats.notify('pa', `[Office update, not from the boss] ${text}\nAcknowledge in one short line.`); // once: the engine's own stopped notice does not fire for a stop made here
      return { ok: true, stopped, left };
    }],
    ['POST', /^\/api\/jobs\/([^/]+)\/start$/, (m) => {
      const job = jobId(m[1]);
      if (!['approved', 'working'].includes(job.status)) throw new O.OfficeError('That job is not waiting to start.', 409);
      const r = gates.recheck(job.id);
      if (!r.ok) throw new O.OfficeError(r.reason || 'The project is not ready yet.', 409);
      broadcast('tasks', tasks.active());
      return { ok: true };
    }],
    ['POST', /^\/api\/jobs\/([^/]+)\/push$/, (m) => askPush(jobId(m[1]).id)],
    ['POST', /^\/api\/tasks\/([^/]+)\/push$/, (m) => { onlySoftware(); return askPush(taskId(m[1])); }], // a small task's branch (no job)
    ['PUT', /^\/api\/agent-teams$/, (m, b) => O.setAgentTeams(dir, b.on)],
    ['PUT', /^\/api\/auto-approve-plans$/, (m, b) => { const r = O.setAutoApprovePlans(dir, b.on); syncJobs(); planJobs(); tasks.scan(); return r; }],
    ['PUT', /^\/api\/parallel$/, (m, b) => { const r = O.setParallel(dir, b.n); tasks.scan(); return r; }],
    ['POST', /^\/api\/tasks\/([^/]+)\/stop$/, (m) => tasks.stop(m[1])],
    ['POST', /^\/api\/tasks\/([^/]+)\/rerun$/, (m) => { const r = tasks.rerun(taskId(m[1])); broadcast('tasks', tasks.active()); return r; }],
    ['POST', /^\/api\/tasks\/([^/]+)\/dismiss$/, (m) => { const r = tasks.dismiss(taskId(m[1])); broadcast('tasks', tasks.active()); return r; }],
    ['POST', /^\/api\/events$/, (m, b) => O.addEvent(dir, b)],
    ['GET', /^\/api\/presets$/, () => Object.entries(require('../office-files/guard').PRESETS).map(([id, p]) => ({ id, label: p.label, about: p.about }))],
    ['GET', /^\/api\/linked$/, () => O.listLinked(dir)],
    ['POST', /^\/api\/linked$/, (m, b) => O.addLinked(dir, b)],
    ['POST', /^\/api\/linked\/remove$/, (m, b) => O.removeLinked(dir, b.path)],
    ['POST', /^\/api\/cleanup$/, (m, b) => {
      if (chats.running().length) throw new O.OfficeError('A chat is still running. Wait for it to finish, or press Stop.', 409);
      const r = O.cleanup(dir, b.items, b.confirm);
      if (r.cleared.activity) { status.reset(); pushStatus(true); }
      broadcast('cleared', r.cleared);
      return r;
    }],
    ['GET', /^\/api\/status$/, () => computeStatus()],
    ['GET', /^\/api\/chats$/, () => ({ running: chats.running() })],
    ['GET', /^\/api\/chat\/([^/]+)$/, (m) => chats.history(chatId(m[1]))],
    ['POST', /^\/api\/chat\/([^/]+)$/, (m, b) => chats.send(chatId(m[1]), b.text)],
    ['POST', /^\/api\/chat\/([^/]+)\/stop$/, (m) => chats.stop(chatId(m[1]))],
    ['POST', /^\/api\/chat\/([^/]+)\/new$/, (m) => chats.reset(chatId(m[1]))],
    ['GET', /^\/api\/activity$/, () => { status.readNew(); return status.feed.slice(-50); }],
    // pasted or dropped image, base64 in JSON: 10 MB decoded is about 13.98 MB of text, so this route alone gets a bigger cap
    ['POST', /^\/api\/attachments$/, (m, b) => O.saveAttachment(dir, b), Math.ceil(10 * 1024 * 1024 * 4 / 3) + 4096],
  ];

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostOk(req)) return send(res, 421, { error: 'Wrong host' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      const route = url.pathname;

      if (route === '/api/ping') return send(res, 200, { app: 'ai-office' });
      if (route.startsWith('/api/')) {
        if (!originOk(req)) return send(res, 403, { error: 'Wrong origin' });
        if (!sameKey(req.headers['x-office-key'] || (route === '/api/stream' ? url.searchParams.get('key') : ''))) {
          return send(res, 401, { error: 'Office key missing or wrong. It is the "key" in office.json.' });
        }
        if (route === '/api/stream' && req.method === 'GET') return stream(req, res);
        for (const [method, re, fn, limit] of R) {
          const m = re.exec(route);
          if (m && req.method === method) {
            const body = ['POST', 'PUT'].includes(method) ? await readBody(req, limit) : {};
            return send(res, 200, await fn(m.map((x) => (x ? decodeURIComponent(x) : x)), body));
          }
        }
        return send(res, 404, { error: 'No such API call' });
      }
      return serveStatic(route, res, req);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      return send(res, status, { error: status === 500 ? 'Something went wrong on the office server' : e.message });
    }
  });

  function serveStatic(route, res, req) {
    const rel = route === '/' ? 'index.html' : decodeURIComponent(route).replace(/^\/+/, '');
    const f = path.resolve(DASH, rel);
    if (!f.startsWith(DASH + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return send(res, 404, 'Not found', 'text/plain');
    let body = fs.readFileSync(f);
    if (rel === 'index.html') {
      // A hard refresh (Ctrl+Shift+R) asks with "no-cache": the page then starts from the default view.
      const fresh = /no-cache/i.test(String(req.headers['cache-control'] || '') + String(req.headers.pragma || ''));
      body = body.toString('utf8').replace('%%OFFICE_KEY%%', key).replace('%%FRESH%%', fresh ? '1' : ''); // same-origin page only
    }
    return send(res, 200, body, TYPES[path.extname(f)] || 'application/octet-stream');
  }

  // ---- live refresh: tell open pages which part of the office changed
  function stream(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    try { res.write(`event: status\ndata: ${JSON.stringify(computeStatus())}\n\n`); } catch { /* office being edited */ }
    req.on('close', () => clients.delete(res));
  }
  const pending = new Set(); let timer = null;
  function changed(area) {
    pending.add(area);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const msg = `event: changed\ndata: ${JSON.stringify([...pending])}\n\n`;
      const areas = [...pending];
      pending.clear();
      for (const c of clients) c.write(msg);
      if (areas.includes('jobs') || areas.includes('tasks') || areas.includes('approvals')) { // one read of the task list for the plan cards and the job rows
        syncJobs(); const all = jobs.ids().length ? tasks.list() : null; planJobs(all); roundsCards(); broadcast('jobs', jobSummary(all));
      }
      if (areas.includes('jobs') || areas.includes('tasks') || areas.includes('office') || areas.includes('approvals')) tasks.scan(); // office.json: an archived staff or a new limit counts at once
      if (areas.some((a) => ['events', 'approvals', 'office', 'staff'].includes(a))) pushStatus();
    }, 150);
  }
  const areaOf = (rel) => {
    const [top, sub] = rel.split(/[\\/]/);
    if (rel.endsWith('.tmp')) return null;
    if (top === 'office.json') return 'office';
    if (['inbox', 'approvals', 'projects', 'staff', 'tasks', 'jobs'].includes(top)) return top;
    if (top === '.office' && sub === 'events.jsonl') return 'events';
    if (top === 'CLAUDE.md' || top === '.archive') return 'staff';
    return null;
  };
  let watcher = null, poll = null;
  function watch() {
    try {
      watcher = fs.watch(dir, { recursive: true }, (ev, name) => { const a = name && areaOf(String(name)); if (a) changed(a); });
    } catch { // older Node on Linux: no recursive watch, so check file times every 1.5 s
      const seen = new Map();
      const scan = () => {
        for (const top of ['office.json', 'inbox', 'approvals', 'projects', 'staff', 'tasks', 'jobs', '.office/events.jsonl']) {
          let sig = '';
          const walk = (f, depth) => { try { const st = fs.statSync(f); sig += st.mtimeMs; if (st.isDirectory() && depth < 3) for (const n of fs.readdirSync(f)) walk(path.join(f, n), depth + 1); } catch { /* gone */ } };
          walk(path.join(dir, top), 0);
          if (seen.has(top) && seen.get(top) !== sig) changed(areaOf(top));
          seen.set(top, sig);
        }
      };
      scan(); poll = setInterval(scan, 1500);
    }
  }
  const beat = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); pushStatus(); }, 25000); // also ages out stale work

  return {
    server,
    listen(p) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => { port = server.address().port; watch(); syncJobs(); planJobs();
          try { ensureIgnored(dir); gates.recover(); } catch (e) { console.error(e); } // worktrees of finished tasks go; tasks left checking finish
          roundsCards();
          tasks.scan(); resolve(port);
          // office document tools: copied and (first time) installed in the background; tests skip it
          if (process.env.AI_OFFICE_NO_DOCTOOLS !== '1') DocTools.ensure(dir, (st) => broadcast('doctools', st)); });
      });
    },
    close() {
      chats.stopAll(); tasks.stopAll();
      clearInterval(beat); clearInterval(poll); clearTimeout(timer); if (watcher) watcher.close();
      for (const c of clients) c.end();
      return new Promise((r) => server.close(r));
    },
  };
}

// Start on the office port, or the next free one. If this office is already running there, reuse it.
async function start(dir, { port } = {}) {
  const cfg = O.loadCfg(dir);
  const first = port || cfg.port || 4747;
  for (let p = first; p < first + 20; p++) {
    if (await isThisOffice(p, cfg.key, dir)) return { port: p, already: true };
    const s = createServer(dir);
    try { const got = await s.listen(p); return { port: got, already: false, close: s.close }; } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
  }
  throw new Error(`No free port between ${first} and ${first + 19}`);
}

function isThisOffice(port, key, dir) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/office', headers: { 'x-office-key': key, host: `localhost:${port}` }, timeout: 800 }, (res) => {
      let s = ''; res.on('data', (d) => { s += d; });
      res.on('end', () => { try { resolve(res.statusCode === 200 && path.resolve(JSON.parse(s).folder) === path.resolve(dir)); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

module.exports = { createServer, start };
