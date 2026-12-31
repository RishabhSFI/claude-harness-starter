# Changelog

## 2026-12-31, harness cef6d59

- 430 changes

## 2026-12-25, harness 6cf08c5

- 719 changes

## 2026-12-18, harness 734a5d9

- 360 changes

## 2026-12-16, harness 2ab0db7

- 288 changes

## 2026-12-16, harness f5e88d0

- 274 changes

## 2026-12-16, harness 26a7106

- 273 changes

## 2026-12-12, harness a977039

- 64 changes

## 2026-12-11, harness c4dbdf7

- 54 changes

## 2026-12-09, harness 75ee6ba

- 8 changes

## 2026-12-09, harness f9edf1d

- 2 changes

## 2026-12-09, harness 51769af

- 7 changes

## 2026-12-09, harness 7a8a5cf

- 28 changes

## 2026-12-09, harness 5d09531

- 66 changes

## 2026-12-05, harness 36d7146

- 2 changes

## 2026-12-05, harness d891083

- 17 changes

## 2026-12-04, harness 1a3a92f

- 155 changes

## 2026-11-27, harness a3a1b0b

- 52 changes

## 2026-11-24, harness 49f2879

- 51 changes

## 2026-11-22, harness 1539dc9

- 61 changes

## 2026-11-19, harness 27a2f8b

- 9 changes

## 2026-11-19, harness 72104a9

- 45 changes

## 2026-11-19, harness 7ee6db7

History was reset to one commit. This release includes:

- Chief of Staff hub (`/cos`, `cos.mjs`): project status, worker sessions per project, PR checks (`pr-check`), usage limits and paused-session resume.
- until-ready gate: loops a worker until the project's checks pass, stops early when the same failure repeats twice, and carries a dead-ends list into each retry.
- Security audit step, scope review and "Asked vs delivered" checks for every PR.
- Wiki (`wiki.mjs`, `skills/wiki/`), history-reader and reader agents, global rules and pstack model sheet.
- Scheduled tasks: morning brief, daily review, resume paused sessions.
- `cos.mjs update` to pull new starter releases.
