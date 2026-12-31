# Chief of Staff: reference

Rarely needed detail, loaded on demand from `SKILL.md` (`H` is the harness folder, as there).

## Hub handoff

When the size hook warns, and at the end of each day's work, put anything
the brief can't see (a decision, a promise to the owner) on the project's
wiki page and write `H/reports/cos-handoff-<date>.md` with **In flight**
(session id, state), **Waiting on the owner**, **To check**, and **What the
last hub learned**. Carry that last section forward from the previous
handoff, add what's new, and drop lines that a tool now does for you.
File each lesson by the global rule "Lessons on the right layer".
`node H/cos.mjs learned` prints the newest one. Then keep working in the
same chat.

If the hub chat was lost and the owner starts a replacement, that one becomes
the permanent hub: it works from the handoff, finds workers with
`mcp__ccd_session_mgmt__list_sessions` and a `list_events` status peek
(through `history-reader` beyond that), and checks their PRs directly.

## Status details

- Missing required secrets (declared per project in `projects.json` as
  `secrets`) show under Needs you; `node H/cos.mjs secrets` lists them all
  with the command that adds each.
- If Needs you starts with a line that the Mac has been up 40+ days, keep it
  first in the brief: past about 49.7 days nothing can reach GitHub until a
  restart.
- A line that a scheduled task differs from its copy in `H/scheduled/`:
  offer to update the task with `mcp__scheduled-tasks__update_scheduled_task`
  (prompt = the file below its `---` line, `~` written out as the home
  folder) and do it on the owner's yes.
- A session whose title is about one project but whose `cwd` is another
  project's folder is misfiled: list it under Needs you and offer to move it.
- Paused chats: `node H/cos.mjs paused --due --json` lists chats stopped at a
  usage limit whose reset has passed. In a chat with the owner, for each entry
  with a `project` and a `localId`, `SendMessage` (`to`: that id): "Your usage
  limit has reset. Continue the task you were working on from where you
  stopped; check your plan and the branch state first. The claim rules in
  ~/Projects/claude-harness/skills/cos/SKILL.md, 'On every /cos', still
  apply." Then run `node H/cos.mjs paused --mark <sessionId> --paused-at <pausedAt>`. List the
  other entries under Needs you, and the ones you woke under In flight. The
  scheduled brief only lists them; `scheduled/resume-paused.md` does the same
  for every chat every 30 minutes once the owner turns that task on.

## Worker brief extras

- Harness work with `git config harness.starterRepo` set: add to the brief
  "After the PR merges into main, run `node cos.mjs publish-starter` from the
  harness. If the leak scan fails, fix the source it names. Never skip the
  publish or the scan."
- A helper's hand-off file holds its findings and what is left.
- Questions and reviews that change nothing skip the `/until-ready` line but
  keep the wiki line.
- Connectors the owner doesn't use daily (Vercel, flovia, Claude Docs, iOS
  simulator) can be turned off to shrink every new chat's start. Don't change
  their settings.

## Cloud workers

A Claude cloud session runs off the Mac on the same Claude plan. Use it when
the Mac has no free session slot.

- Plan usage only. Stop and ask the owner if a step would cost extra.
- No keys, no env files, no real data. Use synthetic data and a local
  database. A task that needs a key or real data stays on the Mac.
- The hooks in `~/.claude` (`walls.mjs`) are not proven to run there. A cloud
  worker pushes only its own task branch and opens a PR. It never merges or
  deploys.
- `~/.claude/CLAUDE.md` is not proven to load there. Paste the text of
  `global/CLAUDE.md` into the brief.
- Name a cloud environment that `mcp__ccd_session__list_start_targets` lists.
  Claim the item from the Mac first, and release it there.
- The PR gets the same checks and reviews as any other. Run the project's
  final check on the Mac.

## Fast-forwards

The repos are squash-only, so bringing `main` into a long-lived branch can't
be a merge. Instead: a worker builds a sync branch from `origin/<branch>`
with main merged in, and opens no PR. Then run `node H/cos.mjs ff <checkout>
<sync-branch> <branch>` and give the owner the command it prints. Labels like
`migration-order-ok` are blocked as a CI bypass; use `ff`, not a label.

## New projects

A folder that already exists: `node H/cos.mjs add <folder> --what "<one
line>" --keywords a,b`. It registers the folder without changing anything in
it, sets `public` to its default branch, and prints what still needs filling
in. Ask the owner what else makes it public (deploy commands, emails) and add
it to `public.notes`.

Something new:

1. Pick a short slug (lowercase, hyphens) and one line on what it is.
2. Run `node H/cos.mjs new <slug> --what "<one line>" --github`. It makes
   `~/Projects/<slug>` with git, a CLAUDE.md that sets pstack and
   `/until-ready` as the way work happens, a private GitHub repo, adds it
   to `projects.json`, and writes its wiki page,
   `H/wiki/projects/<slug>.md`, from the template (through `node H/wiki.mjs
   new-page <slug>`; if that step failed, run it yourself, since the wiki
   lint fails while a project has no page). Commit `projects.json` and
   `wiki/` in `H`. If auto mode blocks the GitHub step, rerun without
   `--github`, carry on, and give the owner the one command to run themselves:
   `gh repo create <your GitHub name>/<slug> --private --source
   ~/Projects/<slug> --push`. The GitHub name comes from `--owner`, else from
   the account `gh` is signed in as.
3. Start its first worker (`cwd` the new folder) with the owner's idea as the
   goal. The brief also asks it to add the project's gate once there is code,
   and to fill in "What's public" in its CLAUDE.md when a deploy exists.
   Update `public` in `projects.json` to match.

## Daily brief

The scheduled task "Chief of Staff morning brief" runs on weekdays and
writes `H/reports/cos-<date>.md`. It lists every request in
`wiki/topics/owner-requests.md` not marked done, oldest first, with how long
each has waited, and every worker in flight with its session id, project, PR
and next step, and the open decisions. If `H/wiki` exists, it also runs `node
H/wiki.mjs lint` and lists stale or broken pages in one line. If the owner
asks "what did I miss", read the latest one first.

## pr-check in a repo with no CI

For a repo with no CI at all, `pr-check` says to rerun with
`--allow-no-checks`. Don't drop such a PR from the merge batch for this alone.

## Optional settings

`cos.config.json` next to `cos.mjs` (copy `cos.config.example.json`; the real
file is gitignored) holds optional settings. `DEFAULT_CONFIG` in
`H/cos-tools.mjs` lists each one with its default.

## PR steward

The steward is the one exception in the global rule "Merges".
`scheduled/pr-steward.md` is the prompt of the scheduled task `pr-steward` (every 2 hours, weekdays, as the owner chose).
Each run: `cos.mjs pr-sweep` plans every open PR of every project; the task
reviews each new commit once (model by the global rule "Size reviews", plus
the scope review), fixes failing checks, merge conflicts and review
findings on the PR's own branch (3 tries, then `flag`, which it messages to the hub chat at once), and merges only an
eligible PR. Review and try markers are the first line of PR comments by the
repo owner's login (`cos.mjs pr-marker`, review markers signed with a per-install
key in `~/.claude/harness-steward.key`, which walls.mjs keeps casual commands away from; any session on this Mac can still run pr-marker); a
review counts for its own commit, and with no key nothing auto-merges.

`pr-check` prints `tier` and `auto-merge`. A project may tighten auto-merge
with `approval` in `projects.json` (`resolveApproval` in `H/pr-policy.mjs`
reads it). The steward merges only through
`cos.mjs pr-automerge <owner/repo#N>`, which re-checks and pins the merge to
the reviewed head. A plain `gh pr merge` (the hub's, after the owner's yes)
is stopped by walls only until pr-check passes, so the steward prompt
forbids it.
Every other merge is the hub's, after the owner's yes.

## Senior review

Risky work gets two checks from the other model family.
`H/skills/senior-review/SKILL.md` lists the six risk rows and says who
reviews, the verdict line, the review contract and what happens after a fail.
Try every eligible family before asking for an exception. `pr-check` prints
`risk`, `built-by` and `senior-review`. A fail never ends in a hand-over: the
builder fixes, and the newest commit gets a new review until it passes. Never
ask the owner to merge a PR to get past a check: after pr-check passes and
the owner's yes, the hub merges. A risky PR never auto-merges. pr-check fails
the `risk` line when GitHub's list of changed files is missing or cut.

**When the other family is out of usage.** The default is that a risky PR
waits. If it should not wait, ask the owner one question in this form and
nothing else: "Gemini is out. <owner/repo#N> is risky (row N, <what>).
Wait, or ship now with a fresh Opus review?" Only the owner's typed answer
counts; a scheduled run waits. The same holds in reverse when Claude is
out. On "ship now", in this order:

1. A fresh session of the builder's own family runs check 2 in full and
   posts its verdict.
2. Add one line to the PR body: `Owner override: "<the owner's exact
   words>" (<YYYY-MM-DD>). <Gemini | Opus> review owed.`
3. Add one line under the claims in `H/wiki/topics/owner-requests.md`:
   `- <YYYY-MM-DD> <HH:MM> owed | <Gemini | Opus> review of <owner/repo#N>
   at <commit> | owner: "<exact words>" | got: <the review it had instead>`
4. Merge with the flag on that one command:
   `HARNESS_OWNER_REVIEW=1 gh pr merge <N> -R <owner/repo> --squash`.
   Without the body line, the log line and a strong review of the head
   commit, pr-check still fails it. The flag counts only on the merge
   command itself, not on a line that wraps it (`bash -c '...'`).

The call covers one case: the other family has no usage left. It does not
cover a fail on the newest commit, a verdict line pr-check cannot read, or
two fails.

`cos.mjs coord` lists every `owed` line at each session start, whatever its
age. When the other family is back it reviews the merged commit; then change
`owed` to `reviewed` on that line and add where the review is. Its findings
become a new item for the owner.

## Keeping the sidebar clean

- File every worker you start into the sidebar group "Chief of Staff":
  `mcp__ccd_sidebar__list_groups`; if missing, `create_group` with that name;
  then `mcp__ccd_sidebar__move_sessions` with the new session's id.
- Once you've verified a worker's PR merged, or its work is superseded or
  done and its PR waits only on the owner, archive it with
  `mcp__ccd_session_mgmt__archive_session` in the same turn, and say so in
  one line.

## Gates

`/until-ready` loops only in projects with `.claude/gate.json`. When status
shows `gate no` for a project with code, send a worker: "draft
.claude/gate.json from this project's real checks (tests, lint, build, QA
script), prove each step passes, commit it on a task branch, open a PR".
Every gate you draft or review ends with `{"name": "security audit", "run":
"node <H>/gate/security-audit.mjs"}`.

## Shared queue ownership

Claims are cooperative: any local session can sign as any lane. The claim
rules are in `skills/cos/SKILL.md`, "On every /cos". That section also names
the file with the rules for the other lanes, when this harness has one.

## Codex fallback

Start when the owner requests cover or COS hands off a PR because Claude
usage is low. This is a session workflow. It starts no background service.
COS records the latest head, tests, remaining work and links to the wiki.
Release the item before the next lane claims it. Antigravity keeps its own
tasks. Never wake a worker on a PR held by another lane.

Run from the main harness checkout. Replace the example with the registered
repository and PR. Use the lowercase repository name for the branch suffix.

    node cos.mjs coord
    node claim.mjs codex store:pr-7 codex/fallback-store-7
    node gate/codex-fallback.mjs check acme/store#7
    node gate/codex-fallback.mjs watch acme/store#7

Read all three handoffs, relevant wiki pages and the PR diff. Check the source
branch for existing claims before taking the item. This reservation covers
coordination only. It gives no permission to push to another lane's branch.
Renew before 12 hours. The steward waits on a live reservation. It never
auto-merges that PR, even after release or expiry. Keep the queue history.

### Until ready

1. Run pr-check and the project gate. Follow the until-ready skill.
   Watch polls pending CI every 30 seconds. It exits on readiness or a blocker.
2. On failure, fix only authorized issues in your own worktree. Send findings
   to the builder for another lane's branch. Leave sensitive fixes with COS.
   Rerun the failed tests, full gate and CI. Read the new head and repeat.
3. Use a fresh reviewer from another family. Codex may review Claude or Gemini
   builds. Use Gemini or Claude for Codex builds. Apply the senior-review rules.
   Record the code and scope verdict with cos.mjs pr-marker review for the
   full head and target branch. Only the actual reviewer posts the signed marker.
   Keep all builder credits if Codex helped fix the PR.
4. Check the reports themselves. Require a completed security audit. For a
   red-team flag, require a separate red-team result. If unavailable, stop.
   Record no pass for skipped or pending work. See the evidence format below.
5. Run watch again. Return to step 2 after each change. If blocked on another
   lane, record the exact gate and next action. Hand off and release the claim.
   A returning coordinator must claim again and repeat the checks.

### Evidence and owner approval

The normal PR checklist still applies. The fallback also reads a trusted
repository owner's PR comment. The first two lines must match this format.
Replace both placeholders with full commit IDs. Link a separate report comment
by the trusted account on this PR. Keep sensitive details out of the report.

    Security audit: pass (commit <head>, base <base>)
    Report: https://github.com/acme/store/pull/7#issuecomment-42

The linked report must start with the following two lines. Replace the summary
with the actual result. Keep the full head and base IDs in both comments.

    Security audit report: pass (commit <head>, base <base>)
    Summary: <actual result>

For a flagged path, use separate comments starting with Red team in place
of Security audit in both lines naming the check. A failed result on the same diff blocks approval.
These are attestations. The coordinator must read and verify their content.
A report link alone cannot establish that a review happened.

Only the coordinator may request approval. Use a normal direct-merge branch.
Leave repositories with mandatory merge queues or external release steps
to the owner. Never select a stacked PR's dependency as a release target.

    node gate/codex-fallback.mjs merge acme/store#7

The owner clicks Merge in the Mac dialog for this PR, target and head.
Cancel, timeout or an unavailable dialog stops the request. Never operate
the dialog for the owner. No chat history, PR text or CLI flag grants approval.
The command rechecks before requesting a squash merge pinned to the head.
Verify the merged state on GitHub. A submission alone does not confirm a merge.
Record the outcome and next step in the queue, handoff and relevant wiki page.
Release the reservation when done.

    node claim.mjs codex store:pr-7 codex/fallback-store-7 released
