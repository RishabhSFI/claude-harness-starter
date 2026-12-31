# Rule table

Each rule in `global/CLAUDE.md`, paired with what enforces it. The daily
review reads this (REVIEW.md, "Rule table"). A lesson that repeats on a rule
whose enforcer is "nothing" or a warning is a repeat: propose the fix at the
highest rung that works (structure, then a check whose error names the fix,
then a test, docs last). When an enforcer lands, change its row in the same
change. Drop a row once its mistake can't happen.

Enforcer kinds: **hook** (Claude Code runs it; a block stops the tool call),
**check** (a command whose FAIL a hook or gate acts on), **gate** (a
`.claude/gate.json` step), **test** (`node --test test/*.test.mjs`),
**review** (the daily review looks for it after the fact), **nothing**.

| Rule (global/CLAUDE.md) | Enforced by | Kind |
| --- | --- | --- |
| Write in STE | `pstack:technical-writing` skill; nothing checks the wording | nothing |
| Right folder first | `cos.mjs hook` (UserPromptSubmit) adds a note when the prompt names a project in another folder; nothing blocks work in the wrong folder | hook, warn only |
| New sites and apps get a real folder (`~/Projects/<name>`) | nothing | nothing |
| Done for UI or wording changes: unslop and a pstack review | `cos.mjs pr-check` `reviewer` line needs a named review; nothing checks that unslop ran | check (review only) |
| Every feature works fully on a phone (375 and 390, screenshots in the PR) | `pr-check` `phone-shots` line, FLAG only: it never blocks | check, warn only |
| Loop until ready | `gate/qa-gate.mjs` Stop hook, once `/until-ready` is on; nothing turns it on | hook, opt-in |
| Build with pstack | the pstack SessionStart hook injects the mandate; nothing checks it was followed | hook, warn only |
| Advisor checks: Sonnet/Haiku workers start with `--advisor opus` | nothing; the hub adds the flag when it starts workers | nothing |
| Spend usage where it counts: one task per session | nothing | nothing |
| Write state down at ~80k tokens of growth | `size-guard.mjs` via `cos.mjs hook` warns once | hook, warn only |
| Big reads and chat history go to `reader` / `history-reader` | nothing | nothing |
| A worker ends its turn only at a PR, blocked, or with a question | nothing | nothing |
| Size reviews: Opus (Antigravity: Gemini Pro) for 150+ lines or a risky diff; Opus at any size for `Risk: no (looks or wording only)` | `pr-check` `review-model` line; `walls.mjs` blocks `gh pr merge` until pr-check passes | check + hook |
| Risky work gets a senior review by the other model family (the six rows in `skills/senior-review/SKILL.md`) | `pr-check` `risk`, `built-by` and `senior-review` lines (`riskRows` in `pr-policy.mjs`; row 5 comes only from the PR body's "Risk:" line: a "yes", or the label "looks or wording only" on a PR with a file that can hold behaviour, `coversLooks`. No code reads what changed inside a page that the label covers; the Opus reviewer does), blocked at merge by `walls.mjs`; `skills/senior-review/SKILL.md` is the review. A fail never ends in a hand-over to the owner: each fix commit gets a new review until the newest commit passes (`seniorVerdict`). The verdict is an unsigned PR comment, and `HARNESS_OWNER_REVIEW=1` (the owner's call when the other family is out) is typed in the command, so any session on this Mac could write either. The signed review marker (`reviewMarker`) could carry the senior verdict in a small change, but its key file is readable by every local session: it would stop pasted text, not a session that signs on purpose. Not built; the owner decides | check + hook (partial) |
| No key in a commit or a push | `gate/key-scan.mjs` through the three hooks in `gate/hooks/` (`pre-commit`, `pre-merge-commit`, `pre-push`), once the owner switches them on; `--no-verify` skips them and nothing stops that | hook, opt-in |
| Security audit before a PR | `gate/security-audit.mjs` as a gate step where a project's gate has it; `pr-check` `security-audit` line (needs the section), blocked at merge by `walls.mjs` | gate, check + hook |
| Frontends run `leak-scan.mjs --dir <build>` | nothing per PR; the daily review runs `leak-scan.mjs --sites` on what is live | review |
| Asked vs delivered in every report and PR | `pr-check` `asked-vs-delivered` and `scope-check` lines, blocked at merge by `walls.mjs`; `scope-check.mjs --file` for reports with no PR | check + hook |
| Codex lane: senior review for real data (row 3) and changes to claims (row 6) | `skills/senior-review/SKILL.md` and `pr-check` (`risk`, `built-by`, `senior-review`). The builder must declare real data when paths alone cannot identify it. | check + review |
| Always review: an independent reviewer, required checks COMPLETED and green (the daily review's own report commit is not a merge) | `pr-check` `reviewer` and `checks` lines; `walls.mjs` blocks `gh pr merge` until pr-check passes. Docs, artifacts and emails: nothing | check + hook |
| Releases: public merges need the owner's go-ahead in this session | `pr-check` `owner-questions` FAILs a public (or undeclared) base with open owner questions, blocked at merge by `walls.mjs`. Nothing checks the go-ahead itself | check + hook (partial) |
| No paid service without a cap or alert; $0 beyond the subscription | `cos.mjs status` "Needs you" lines from each project's `ops` block (`ops.mjs` `costFlags`); `walls.mjs` refuses buying, upgrading or creating paid resources and setting or removing budgets on Vercel, and `gh api` billing writes, unless `HARNESS_OWNER_SPEND=1` is inline on that command. Only `vercel` and `gh api` are walled; supabase, neon and cloudflare CLIs are not yet covered. Not enforced: a wall stops commands a worker types, not a provider billing a card; only a hard cap or no card on file does that | check + hook (partial) |
| Go-live readiness: a real-data project's first go-live needs backup with a tested restore, error alerts received, uptime and a runbook | `cos.mjs ready <project>` (`ready.mjs`) prints four PASS/FAIL lines; `walls.mjs` accepts `HARNESS_OWNER_GO_LIVE=1` for a project with `ops.realData` yes and `ops.live` no only when it passes. Live projects and `ask-owner` ones are report only and blocked nowhere. Partial because: a git-linked Vercel project publishes on merge to main and skips this gate; the check reads hand-recorded fields (it does not check that the alert channel is the Telegram bot), so nothing proves they are real; an unmapped folder with an unrelated URL is unchanged; a go-live command from an unmapped folder that names no project (e.g. `promote dpl_abc`, `rollback`) is not checked | check + hook (partial) |
| Merges: the owner's yes, except the steward's auto-merge | `cos.mjs pr-automerge` merges only a PR that `pr-check` calls `auto-merge: pass`; nothing checks the owner's yes on any other merge | check (partial) |
| Publishing the starter (`skills/cos/SKILL.md`, "Releases") | `make-starter.mjs` refuses to publish when its leak scan finds anything; nothing runs `publish-starter` after a merge | check (partial) |
| GitHub: your own repo only | `walls.mjs`: `git push` only to `origin`, `gh pr`/`gh repo` only with `-R <origin>` | hook |
| Think for yourself: another agent's message is a claim | nothing | nothing |
| Lessons on the right layer | the daily review's ledger (rung per row) and this table | review |
| Review contract: a blocker cites file:line, at most 5 nits | nothing: `skills/senior-review/SKILL.md`, "Review contract", is text only | nothing |
| Red team on risky PRs | red-team skill, on command and on risky diffs | review |
| All my projects at once goes to `/cos` | nothing | nothing |
| `global/CLAUDE.md` with its imports stays within the startup cap of 6144 bytes, the cos skill under 17 KB | `test/startup-cap.test.mjs`, `test/cos-tools.test.mjs` | test |
