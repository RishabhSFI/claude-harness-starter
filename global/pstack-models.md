# pstack model configuration

Per-role model overrides for pstack skills. Each pstack SKILL.md names its defaults in a Models section; the values here override those defaults. Delete a line to fall back to the skill default. A value of `inherit-parent` or `auto` runs that role on the parent session's model (the `Agent` call omits `model`); an alias entry in a panel list still counts toward that panel's fan-out. A model may carry a reasoning effort, as in `opus @xhigh` (levels: low, medium, high, xhigh, max); the role's subagent then runs at that level, each entry of a panel list on its own. `default effort` sets the level for a value without one; `session` keeps the parent session's effort. `session hook: off` stops the Claude Code, Codex, or Muse SessionStart hook, or the pstack Pi extension, from injecting the poteto-mode mandate; any other value, or no line, leaves it on.

Trimmed 2026-12-08 for the move to the Pro plan: panels run one Sonnet entry; perf and hillclimb on Sonnet. Chosen 2026-11-05 from a usage measurement: routine building and parallel workers on Sonnet, judgment and hard debugging on Opus.

Chat-history reading (the recall skill's "fast, cheap model" miners, what-did-i-get-done, any transcript search) runs on haiku through the harness's history-reader agent. pstack has no role line for it, so the rule lives in CLAUDE.md.

feature, refactoring: sonnet
bug-fix: opus
perf-issue: sonnet
hillclimb: sonnet
judgment and prose: opus
strongest judgment: opus
how explorer: sonnet
how explainer: sonnet
why investigators: sonnet
why synthesizer: opus
reflect tooling: sonnet
reflect judgment, divergent, synthesizer: opus
arena runners: sonnet
arena cross-judge pool: sonnet
swarm workers: sonnet
architect runners: sonnet
interrogate reviewers: sonnet

default effort: session
session hook: on
