# Jobs end to end: one real run

Date: 2026-11-28. Node 22, Claude Code 2.1.332, Linux. Every person (the lead and five staff) ran on Haiku.
Script: `spike/jobs-e2e.js`. It ran once (it was not run again).

## What the script does

It makes a scratch software office in the temp folder with a lead and five staff (Product Analyst, Backend Engineer, Frontend Engineer,
QA Engineer, Reviewer). It makes a tiny project repo (`sum.js`, a passing `test.js`, a `README.md`, test command `npm test`, branch `main`)
linked on the Projects page, and a local bare repo as `origin`. It starts the real server on a free local port. Then it plays the lead:
it writes `jobs/sub-and-readme.md` and two task files exactly in the shape OFFICE.md and the lead's CLAUDE.md describe (`staff:` empty,
`role:`, `project:`, `job:`, `kind: code`), decides the plan card through the server's HTTP route with the office key, and waits.
It never approves the push. Nothing used the network except the `claude` runs. The temp folders were removed at the end.

The two tasks: `add-sub` (Backend Engineer: add `sub` to `sum.js` and a test for it) and `readme-usage` (Frontend Engineer: add a Usage
section to `README.md` that calls `sum(2, 3)` and `sub(5, 3)`). The brief said "failing-until-fixed test.js"; I made the test pass at the
start instead, because a failing base would fail the README task's test run whatever it did.

## Result per task

| Task | Statuses passed through | Rounds | Reviewer's first line | Runs | Tokens (in / out / cache write / cache read) | Cost |
|---|---|---|---|---|---|---|
| `add-sub` | new, working, checking, done | 0 | `VERDICT: pass` | 2 (author, one review) | 22 / 4,952 / 20,781 / 132,732 | $0.0036 |
| `readme-usage` | new, working, checking, done | 1 | first review `VERDICT: changes`, second `VERDICT: pass` | 4 (author, review, fix, review) | 32 / 9,530 / 28,180 / 204,590 | $0.0099 |

The lead was woken once by the engine (when the job finished): 1 run, tokens 12 / 3,933 / 13,891 / 79,906, $0.0026.
All 7 runs together: $0.0161. Wall time from start to the lead's reply: 90 seconds. The plan card was approved one second after the server started.

## What the job produced

Plan card text: the project, one line per task ("any Backend Engineer: ...", "any Frontend Engineer: ..."), and "Approve starts the work. Reject stops the job."

Job branch `office/sub-and-readme`, newest first:

```
8f0f0fc Merge branch 'office/readme-usage' into office/sub-and-readme
e2eb0de Drop sub from README usage example
8d5ca50 Merge branch 'office/add-sub' into office/sub-and-readme
a9ba18b Add Usage section to README with sum and sub example
2276dcd Add sub function to calculator
```

The user's branch `main` did not move (same head, clean status), and `origin` had no refs. Branches `office/add-sub`,
`office/readme-usage` and `office/sub-and-readme` exist in the project. One approval was pending, the push card:

```
Push branch office/sub-and-readme to origin
Project: scratch-calc
Pushes to: <temp>/remote.git
Branch: office/sub-and-readme

Changes:
    README.md | 8 ++++++++
    sum.js    | 3 ++-
    test.js   | 3 ++-
    3 files changed, 12 insertions(+), 2 deletions(-)

Approve pushes this one branch with your own git login. Nothing else is pushed.
To open a pull request afterwards: gh pr create --head office/sub-and-readme
```

Expectations from the brief: both tasks `done` (held), job branch has both changes (held for the code; see below for the README), user's
branch unchanged (held), one pending push approval (held), job `done` (held).

## What went wrong or was awkward

1. **The two tasks were written as parallel, but one depended on the other.** The README task asked for an example calling `sub`, and `sub`
   only exists on the other task's branch. I wrote no `needs:` between them, and nothing in the lead's instructions says to think about it:
   they say "split the work so each task owns different files", and different files was true. The README author wrote the example anyway and
   its report said: "One thing needs Hana's attention: `sub` does not exist yet." The reviewer then asked for changes (round 1), the author
   fixed it the cheap way (commit "Drop sub from README usage example"), and the second review passed. The final README therefore shows only
   `sum`, so the job's own goal ("the README shows how to call both functions") was not met, and the review and the round did not notice. The
   office worked as designed; the plan was the weak part. A lead that writes `needs: add-sub` on the README task would have avoided it. The
   lead's instructions could say so in one line (a task that uses another task's code needs it).
2. The review rounds machinery did run for real once (changes, then pass) and cost about $0.005 of the README task's $0.0099. The first
   reviewer's full text was not kept (the scratch folders were removed on success), so it is not quoted here.
3. Staff reports name the worktree path (`<temp>/office/worktrees/<task>`), which is fine for the lead but is an internal path.
4. The lead's wake-up run happened once, at the end of the job. It did not write new tasks or change files.

## Not measured

- Windows and Mac (this ran on Linux only).
- Larger models: only Haiku. Sonnet and Opus staff may write plans, reports and reviews differently.
- Parallel merge conflicts: the two tasks touched different files, so no conflict-and-fix round was exercised.
- A failing review round was seen once (one review "changes"), but never the boss's rounds card after 2 rounds.
- Failing tests in a round: the tests passed on the first try for both tasks.
- A real lead writing the plan: the script wrote the job and tasks, so how well a Haiku or larger lead follows the instructions is unknown.
- The push itself (not approved on purpose) and a real remote.
- Cost per job at a realistic size: this job was tiny.
