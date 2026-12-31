// What counts as a routine PR, and the review/steward markers the PR steward leaves in PR comments.
// Leaf module: cos-tools.mjs (pr-check), pr-sweep.mjs and walls.mjs all read it.
//
// Markers are the first line of a PR comment written by the owner's own gh login (comments by anyone else are ignored):
//   <!-- harness-review commit=<sha> base=<branch> verdict=pass|findings scope=pass|fail reviewer=<model> sig=<hmac> -->
//   <!-- harness-steward commit=<sha> try=<n> -->
// A review counts only for the commit and base branch it names, so a new push is reviewed again and an unchanged commit never is.
// The sig is an HMAC with a per-install key (~/.claude/harness-steward.key, made by `cos.mjs pr-marker`), so text a PR
// author or an injected comment pastes in is not a review. Without the key file no review verifies: nothing auto-merges.
// Residual limit: every session on this Mac runs as the owner's gh login and could call pr-marker itself.
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const keyFile = () => process.env.HARNESS_STEWARD_KEY_FILE || join(homedir(), '.claude', 'harness-steward.key');

/** The install's signing key. `create` makes it (mode 0600) when missing; otherwise a missing key is null. */
export function stewardKey({ create = false } = {}) {
  const f = keyFile();
  if (existsSync(f)) return readFileSync(f, 'utf8').trim() || null;
  if (!create) return null;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(f, 0o600);
  return readFileSync(f, 'utf8').trim();
}

const signed = (a, key) => createHmac('sha256', key).update(`review|${a.commit}|${a.base}|${a.verdict}|${a.scope}|${a.reviewer}`).digest('hex').slice(0, 32);

// The risk test. A change is risky when a mistake in it could cost money, let the wrong person in, lose or expose data,
// leak a secret, go public, or weaken the checks. Size is not part of it. A risky PR needs a senior review by the other
// model family (skills/senior-review/SKILL.md). Row 5 (public on merge) has no path rule: the PR body's "Risk:" line carries it.
// The path words are a backstop. The builder's "Risk:" line can raise the risk and can never lower what a path shows.
const GATE_CODE = 'walls|pr-policy|cos-tools|cos|scope-check|pr-sweep|qa-gate|leak-scan|key-scan|security-audit|until-ready|fingerprint|ready|coord|make-starter|make-codex-starter|starter-update|rule-dupes|startup-size|startup-cap|changed-tests';
// Row 6: the gate's own code and its tests (everything under a gate/ folder), the project registry the gate reads, CI and hook settings, commit hooks,
// the key scan's allow list, and the rule files the agents and reviewers follow.
export const GATE_PATH = new RegExp(
  '(^|/)claim(\\.test)?\\.mjs$|' +
  `(^|/)(test/)?(${GATE_CODE})(\\.test)?\\.mjs$|(^|/)gate/|(^|/)codex-starter/agents/|(^|/)projects\\.json$|(^|/)install\\.sh$|(^|/)\\.github/workflows/|(^|/)\\.(husky|githooks)/|(^|/)githooks/|(^|/)\\.key-scan-allow$|(^|/)\\.claude/(settings[^/]*\\.json$|hooks/)|(^|/)gate\\.json$` +
    '|(^|/)(AGENTS|CLAUDE|GEMINI)[^/]*\\.md$|(^|/)(RULES|REVIEW)\\.md$|(^|/)skills/(senior-review|scope-review|security-audit|until-ready|red-team|cos)/|(^|/)agents/[^/]*review[^/]*\\.md$|(^|/)scheduled/[^/]+\\.md$',
  'i',
);
export const RISK_ROWS = Object.freeze([
  [1, 'money', /payment|billing|stripe|invoice|payout|refund|accounting|money|wallet|payroll|settlement|pricing|robux|receipt|storeids?|game-?pass|dev-?product|checkout|subscription/i],
  [2, 'access', /auth|login|passw|session|jwt|cookie|middleware|(?<![a-z])rls(?![a-z])|polic|permission|sign-?in|sign-?up|2fa|two-?factor|totp|(?<![a-z])mfa(?![a-z])|(?<![a-z])roles?(?![a-z])|rbac|(?<![a-z])admin/i],
  [3, 'data that cannot be re-made', /delete|purge|migrat|\.sql$|export|backup|restore|retention|erase/i],
  [4, 'secrets and settings', /secret|crypto|\.env|credential|api-?key|\.pem$|(^|\/)vercel\.json$|netlify\.toml$|wrangler\.toml$|next\.config\.|(^|\/)Dockerfile/i],
  [6, 'the checks themselves', GATE_PATH],
  // Merge machinery by name (auto-merge, merge-watch). A plain "merge" in an app file name (merge-sort, mergeCart) is not the checks.
  [6, 'the checks themselves', /(^|\/)[^/]*(auto-?merge|merge-?(watch|wall|gate|policy|steward|guard)|pr-?merge)/i],
]);
export const RISK_ROW_NAMES = Object.freeze({ 1: 'money', 2: 'access', 3: 'data that cannot be re-made', 4: 'secrets and settings', 5: 'public on merge', 6: 'the checks themselves' });
// A review of a large diff still needs a strong model (Opus or Gemini Pro), risky or not.
export const RISKY_LINES = 150;
export const RISKY_PATH = /auth|login|passw|secret|session|jwt|cookie|middleware|crypto|\.env|\brls\b|polic|permission|payment|billing|stripe|invoice|payout|refund|accounting|money|wallet|delete|purge|migration|\.sql$|merge/i;
const rtWord = (s) => {
  const lo = s.toLowerCase();
  const title = s[0].toUpperCase() + lo.slice(1);
  const up = s.toUpperCase();
  return `(?:(?:^|[^a-zA-Z0-9]|[0-9])${lo}(?=$|[^a-zA-Z0-9]|[A-Z0-9])|${title}(?=$|[^a-zA-Z0-9]|[A-Z0-9])|(?:^|[^a-zA-Z0-9]|[a-z0-9])${up}(?=$|[^a-zA-Z0-9]|[A-Z][a-z]|[0-9]))`;
};
const RT_WORDS = ['roles?', 'isolation', 'tenants?', 'uploads?', 'docs', 'files', 'portal', 'public', 'tokens?', 'intake', 'ai', 'secrets?'].map(rtWord).join('|');
const RT_KEY_PREFIX = ['api', 'secret', 'access', 'auth', 'client', 'signing', 'private', 'master', 'encryption', 'session', 'token', 'hmac', 'webhook', 'service', 'anon', 'jwt', 'ssh'].map(rtWord).join('|');
const RT_KEYS = `(?:${RT_KEY_PREFIX})[_-]?(?:keys?|Keys?|KEYS?)(?=$|[^a-zA-Z0-9]|[A-Z0-9])`;
export const REDTEAM_PATH = new RegExp(`${RT_WORDS}|${RT_KEYS}|[sS]\\/\\[(?:tenant|Tenant|TENANT)\\]`);
export const redteamPaths = (files) => files.filter((f) => REDTEAM_PATH.test(f));
// Paths that are not "risky" but still need the owner's eye: CI, deploy and harness guard files.
const SENSITIVE_PATH = /(^|\/)\.(github|claude|husky)\/|(^|\/)AGENTS\.md|(^|\/)\.npmrc|(^|\/)\.mcp\.json|(^|\/)\.(codex|agents|cursor|vscode)\/|GEMINI\.md|CLAUDE\.local\.md|\.pnpmfile|\.pre-commit-config|\.gitlab-ci|(yarn|pnpm)-lock|requirements[^/]*\.txt|(^|\/)(Cargo\.(toml|lock)|go\.(mod|sum)|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|bun\.lockb?|\.cursorrules)$|(^|\/)Makefile|netlify\.toml|next\.config\.|(^|\/)supabase\/functions\/|vercel\.json|(^|\/)walls\.mjs|(^|\/)cos\.mjs|projects\.json|(^|\/)CLAUDE\.md|(^|\/)gate\.json|package(-lock)?\.json|Dockerfile/i;
// A file with "merge" in its name needs the owner's eye for the routine tier, but is not row 6 of the risk test.
const MERGE_NAME = /merge/i;
const DOC_FILE = /\.(md|rst)$/i;
// Files an agent reads as instructions. A PR that changes one is never "docs only".
// Any text file in a dot folder counts (.agent/rules, .gemini, .codex, .cursor, .claude): that is where agents keep their rules.
export const INSTRUCTION_FILE = /(^|\/)SKILL\.md$|(^|\/)(skills|agents|prompts|scheduled|global|rules|workflows)\/.+\.(md|mdc|txt)$|(^|\/)\.[^/]+\/.*\.(md|mdc|txt)$|(^|\/)(AGENTS|CLAUDE|GEMINI)[^/]*\.md$|\.prompt\.md$|(^|\/)\.cursorrules$|\.mdc$/i;
// Pictures, video, fonts and PDFs: a risky word in such a name (a screenshot called "login.png") says nothing about the change. SVG stays in: it can carry script.
const MEDIA_FILE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|mp4|mov|webm|mp3|wav|pdf|woff2?|ttf|otf)$/i;
// A test of money, access or data code is not that code, so rows 1 to 3 skip it. The gate's own tests stay in row 6, and a secret in a test file stays in row 4.
// Rows 1 to 3 also skip the gate's own files (pr-policy.mjs is not an access policy): row 6 already has them.
// A test file is told by its own name (auth.test.ts, login.spec.ts, test_billing.py), by a folder that only ever holds tests (__tests__, e2e),
// or by a test/ or tests/ folder at the repo root. A folder named test deeper down is not enough (app/api/test/login/route.ts is a route),
// and a .sql file is never a test.
const TEST_CODE = '(?:[cm]?[jt]sx?|py|go|rb|rs|luau?)';
const TEST_FILE = new RegExp(`[._-](test|spec)\\.${TEST_CODE}$|(^|/)test_[^/]+\\.py$|^(__tests__|e2e|cypress|playwright)/.*\\.${TEST_CODE}$|(^|/)__tests__/.*\\.${TEST_CODE}$|^tests?/.*\\.${TEST_CODE}$`, 'i');
export const MAX_TRIES = 3;
const GH_FILE_CAP = 100;

const sizeOf = (pr) => (Number(pr?.additions) || 0) + (Number(pr?.deletions) || 0);
const short = (paths) => `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3})` : ''}`;
// A plain doc is not risky by its name. An instruction file, a gate file and a doc named for a secret still are.
const plainDoc = (f) => DOC_FILE.test(f) && !GATE_PATH.test(f) && !INSTRUCTION_FILE.test(f) && !/secret|\.env/i.test(f);

/** The risk rows a PR's paths touch: [{row, name, paths}], lowest row first. Empty when no path is risky. `tests: true` also counts test files in rows 1 to 3 (the approval tier does). */
export function riskRows(files, { tests = false } = {}) {
  const code = files.filter((f) => !MEDIA_FILE.test(f) && !plainDoc(f));
  const byRow = new Map();
  for (const [row, , re] of RISK_ROWS) {
    const paths = code.filter((f) => re.test(f) && (tests || row > 3 || (!TEST_FILE.test(f) && !GATE_PATH.test(f))));
    if (paths.length) byRow.set(row, [...new Set([...(byRow.get(row) ?? []), ...paths])]);
  }
  return [...byRow].sort((a, b) => a[0] - b[0]).map(([row, paths]) => ({ row, name: RISK_ROW_NAMES[row], paths }));
}

// The label "Risk: no (looks or wording only)" takes a change to an already public page out of row 5. It covers only files that hold looks or wording.
const STYLE_FILE = /\.(css|scss|sass|less)$/i;
const COPY_FILE = /(^|[/_.-])(copy|wording|strings|translations)\.(json|ya?ml)$|(^|\/)(locales|messages|i18n|translations)\/[a-z]{2}(-[a-z]{2})?\.json$/i;
// Markup counts by the last word of its name: a page or a plain display part. A form, a layout (it holds the scripts) or an unknown name does not.
const DISPLAY = ['page', 'sections?', 'hero', 'header', 'footer', 'banner', 'wordmark', 'logo', 'icons?', 'cards?', 'heading', 'title', 'text', 'copy', 'testimonials?', 'gallery', 'image', 'picture', 'badge', 'divider', 'grid'];
const MARKUP_FILE = new RegExp(`(?:${DISPLAY.map((w) => `(?:^|[/_-])${w}|${w[0].toUpperCase()}${w.slice(1)}`).join('|')}|(?:^|/)index(?=\\.html$))\\.(?:tsx|jsx|vue|svelte|astro|html)$`);
const PRICE_DATA = new RegExp(['plans?', 'prices?', 'tiers?', 'fees?', 'rates?', 'discounts?', 'coupons?', 'pricing', 'price-?lists?', 'costs?', 'subscriptions?', 'refunds?', 'checkout', 'billing', 'payments?'].map(rtWord).join('|'));
// A word in a markup path that says the file does more than show something.
const BEHAVIOUR = new RegExp(['forms?', 'scripts?', 'analytics', 'tracking', 'tracker', 'consent', 'redirects?', 'api'].map(rtWord).join('|'));
/** A markup file or an SVG: its name does not show what changed inside, so the Opus reviewer reads it. */
export const looksToRead = (f) => (MARKUP_FILE.test(f) && !BEHAVIOUR.test(f)) || /\.svg$/i.test(f);
/** Whether "looks or wording only" can cover the file: styles, pictures, video, fonts, tests, copy, plain docs, and the files above. */
export const coversLooks = (f) => STYLE_FILE.test(f) || (MEDIA_FILE.test(f) && !/\.pdf$/i.test(f)) || TEST_FILE.test(f) || (!PRICE_DATA.test(f) && (COPY_FILE.test(f) || plainDoc(f) || looksToRead(f)));

/** Why a PR is risky by its paths (needs the other family's senior review), or null. Size is not part of it. */
export function riskOf(pr, files) {
  const rows = riskRows(files);
  const why = rows.map((r) => `row ${r.row} ${r.name}: ${short(r.paths)}`);
  const beyond = riskMark(pr?.body)?.looks ? files.filter((f) => !coversLooks(f) && !rows.some((r) => r.paths.includes(f))) : [];
  if (beyond.length) why.push(`row 5 ${RISK_ROW_NAMES[5]}: "looks or wording only" does not cover ${short(beyond)}`);
  return why.length ? why.join('; ') : null;
}

/** Why a PR's review needs a strong model (Opus or Gemini Pro), or null when a Sonnet review is enough. */
export function strongReviewWhy(pr, files) {
  const size = sizeOf(pr);
  const why = [];
  if (size >= RISKY_LINES) why.push(`${size} changed lines`);
  if (riskMark(pr?.body)?.looks) why.push('the body says looks or wording only');
  const risk = riskOf(pr, files);
  if (risk) why.push(`risky paths (${risk})`);
  // Nothing that the path rule on main sends to a strong reviewer may need less here, tests and merge names included.
  const mainRule = files.filter((f) => RISKY_PATH.test(f));
  if (mainRule.length && !risk) why.push(`path rule from main (${short(mainRule)})`);
  return why.length ? why.join('; ') : null;
}

// ---- who built it, and the risk mark, from the PR body ----

const FAMILIES = [
  ['claude', /\b(?:claude|opus|sonnet|haiku)\b/i],
  ['gemini', /\b(?:gemini|antigravity|agy)\b/i],
  ['gpt', /\b(?:(?:chat)?gpt\d*|codex|openai)\b/i],
];
/** The model families a line names: 'claude', 'gemini', 'gpt'. */
export const familiesIn = (text) => FAMILIES.filter(([, re]) => re.test(String(text ?? ''))).map(([name]) => name);
/** A review line names a strong model and no weaker one ("Sonnet, instead of Gemini Pro" is not strong). */
export const isStrongReview = (text) => STRONG_MODEL.test(text) && !WEAK_MODEL.test(text);
/** A strong review by Opus and no other family ("Gemini Pro, not Opus" is not one). */
export const isOpusReview = (text) => isStrongReview(text) && /\bopus\b/i.test(text) && familiesIn(text).join() === 'claude' && !/\b(?:not|no|without|instead of|rather than)\s+(?:an?\s+)?(?:claude\s+)?opus\b/i.test(text);
/** Opus or Gemini Pro, and not "Opus was out of usage". */
const WEAK_MODEL = /\b(?:sonnet|haiku|flash|lite|mini|nano)\b/i;
const OPUS_OR_GEMINI_PRO = /\b(?:opus|gemini(?:[\s-]+[\d.]+)?[\s-]+pro)\b(?![^\n]{0,12}\b(?:was\b|unavailable|out of|failed|skipped|did not|didn't))/i;
const CODEX_SENIOR = /^Codex,\s*(?:gpt-6|gpt-6\.3-astra),\s*commit [0-9a-f]{40}$/i;
export const STRONG_MODEL = new RegExp(`${CODEX_SENIOR.source}|^(?!Codex,).*?${OPUS_OR_GEMINI_PRO.source}`, 'i');
// A line inside a code fence or an HTML comment is not one of the body's own lines.
const visible = (body) => {
  let fence = null;
  return String(body ?? '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split('\n')
    .filter((l) => {
      const m = /^[ \t]*(```|~~~)/.exec(l);
      if (m && !fence) fence = m[1];
      else if (m && fence === m[1]) fence = null;
      else return !fence;
      return false;
    })
    .join('\n');
};
const bodyLines = (body, label) => [...visible(body).matchAll(new RegExp(`^[ \\t]*(?:[-*][ \\t]+)?\\**${label}:\\**[ \\t]*([^\\n]*)$`, 'gim'))].map((m) => m[1].trim());

/** The body's "Built by:" lines: {text, families} or null when there is none. */
export function builtBy(body) {
  const lines = bodyLines(body, 'Built by').filter(Boolean);
  return lines.length ? { text: lines.join('; '), families: [...new Set(lines.flatMap(familiesIn))] } : null;
}

const LABEL_RUN = /^(?:(?:only|just|the|looks|wording|and|or|changes?)(?![a-z0-9])[\W_]*)+/i;
/**
 * Whether a "no" gives "looks or wording only" as its reason. The reason must open with a run of label words.
 * The run must end the line or stop at punctuation, so "no, only looks up a value" is an ordinary no.
 * A note may follow when the run says "only" or names both words, so "no (wording, layout)" is an ordinary no.
 */
function saysLooks(line) {
  const [, mark, reason] = /^no(?:\s+risk)?(?![a-z0-9])([\W_]*)(.*)$/i.exec(line) ?? [];
  const run = LABEL_RUN.exec(reason ?? '')?.[0];
  if (!run) return false;
  const words = run.toLowerCase().match(/[a-z]+/g);
  const has = (w) => words.includes(w);
  if (!has('looks') && !has('wording')) return false;
  const both = has('looks') && has('wording');
  if (!has('only') && !/[^\s_*]/.test(mark) && words.some((w) => w.startsWith('change'))) return false;
  if (run.length === reason.length) return true;
  if (both && words.at(-1) === 'only') return true;
  return (both || has('only')) && /[,;:.()[\]\u2013\u2014]|\s-+\s/.test(/[\W_]*$/.exec(run)[0]);
}
/** The body's "Risk:" mark: {risky, rows, text} (plus looks: true when a "no" says "looks or wording only"), {invalid: text} for a line that is not "no" or "yes (row N)", or null when there is none. Any "yes" line wins. */
export function riskMark(body) {
  const lines = bodyLines(body, 'Risk');
  if (!lines.length) return null;
  const yes = lines.filter((l) => /^yes\b/i.test(l));
  const rows = [...new Set(yes.flatMap((l) => [...l.matchAll(/\brows?\s*((?:[1-6]\s*(?:,|and|&)?\s*)+)/gi)].flatMap((m) => m[1].match(/[1-6]/g) ?? [])).map(Number))].sort();
  if (yes.length) return rows.length ? { risky: true, rows, text: yes.join('; ') } : { invalid: yes[0] };
  const bad = lines.find((l) => !/^no\b/i.test(l));
  return bad !== undefined ? { invalid: bad } : { risky: false, rows: [], text: lines[0], looks: lines.some(saysLooks) };
}

export const DEFAULT_APPROVAL = Object.freeze({ autoMerge: true, routineMaxLines: RISKY_LINES, riskyPaths: [] });

/** The project's approval policy from projects.json (`approval`), defaults filled in. Throws on a malformed entry. */
export function resolveApproval(raw) {
  if (raw == null) return { ...DEFAULT_APPROVAL, riskyPaths: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('approval must be an object');
  const bad = Object.keys(raw).filter((k) => !(k in DEFAULT_APPROVAL));
  if (bad.length) throw new Error(`approval has unknown key(s): ${bad.join(', ')}`);
  const a = { ...DEFAULT_APPROVAL, riskyPaths: [] };
  if ('autoMerge' in raw) {
    if (typeof raw.autoMerge !== 'boolean') throw new Error('approval.autoMerge must be true or false');
    a.autoMerge = raw.autoMerge;
  }
  if ('routineMaxLines' in raw) {
    // A project may only be stricter than the global 150-line rule.
    if (!Number.isInteger(raw.routineMaxLines) || raw.routineMaxLines < 0 || raw.routineMaxLines > RISKY_LINES) throw new Error(`approval.routineMaxLines must be a whole number from 0 to ${RISKY_LINES}`);
    a.routineMaxLines = raw.routineMaxLines;
  }
  if ('riskyPaths' in raw) {
    if (!Array.isArray(raw.riskyPaths) || raw.riskyPaths.some((s) => typeof s !== 'string' || !s)) throw new Error('approval.riskyPaths must be a list of regex strings');
    raw.riskyPaths.forEach((s) => new RegExp(s, 'i'));
    a.riskyPaths = [...raw.riskyPaths];
  }
  return a;
}

/**
 * "routine" or "needs you". Routine is docs only (no secrets, CI/deploy files, gate files or agent instruction files), or under the line cap with no risky path.
 * @returns {{tier: 'routine' | 'needs you', why: string}}
 */
export function tierOf(pr, files, approval = DEFAULT_APPROVAL) {
  if (!files.length) return { tier: 'needs you', why: 'no changed files listed' };
  if (Number(pr?.changedFiles) > files.length) return { tier: 'needs you', why: `gh listed ${files.length} of ${pr.changedFiles} changed files, so the rest can't be checked` };
  if (files.length >= GH_FILE_CAP) return { tier: 'needs you', why: `${files.length} files listed; gh may cut the list at ${GH_FILE_CAP}, so it can't be checked` };
  const extra = approval.riskyPaths.map((s) => new RegExp(s, 'i'));
  const hits = (f, ...res) => res.some((re) => re.test(f));
  const sensitive = files.filter((f) => hits(f, SENSITIVE_PATH, MERGE_NAME, ...extra));
  if (sensitive.length) return { tier: 'needs you', why: `sensitive path: ${sensitive.slice(0, 3).join(', ')}` };
  // An agent reads these as its rules, so a change to one is never "docs only", whatever its extension.
  const instructions = files.filter((f) => GATE_PATH.test(f) || INSTRUCTION_FILE.test(f));
  if (instructions.length) return { tier: 'needs you', why: `agent instruction or gate file: ${short(instructions)}` };
  if (files.every(plainDoc)) return { tier: 'routine', why: 'docs only' };
  const risky = riskRows(files, { tests: true }).flatMap((r) => r.paths);
  if (risky.length) return { tier: 'needs you', why: `risky path: ${[...new Set(risky)].slice(0, 3).join(', ')}` };
  const size = sizeOf(pr);
  if (size >= approval.routineMaxLines) return { tier: 'needs you', why: `${size} changed lines (routine is under ${approval.routineMaxLines})` };
  return { tier: 'routine', why: `${size} changed lines, no risky paths` };
}

// ---- markers ----

const REVIEW_MARK = /^<!--\s*harness-review\s+([^>]*?)\s*-->/;
const STEWARD_MARK = /^<!--\s*harness-steward\s+([^>]*?)\s*-->/;
const attrs = (s) => Object.fromEntries([...s.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));

/** A comment counts only when its author is one of `trusted` (logins, case-insensitive). */
const trustedComments = (comments, trusted) => {
  const ok = new Set(trusted.map((t) => t.toLowerCase()));
  return (Array.isArray(comments) ? comments : []).filter((c) => ok.has(String(c?.author?.login ?? '').toLowerCase()) && typeof c.body === 'string');
};

/** Reviews of the PR, oldest first: {commit, verdict, scope, reviewer}. */
export function reviewsOf(comments, trusted) {
  const key = stewardKey();
  if (!key) return [];
  return trustedComments(comments, trusted)
    .map((c) => REVIEW_MARK.exec(c.body.trimStart()))
    .filter(Boolean)
    .map((m) => attrs(m[1]))
    .filter((a) => /^[0-9a-f]{7,40}$/i.test(a.commit ?? '') && a.sig === signed(a, key));
}

/** The review of exactly `head`, or null. Any findings or scope failure on that commit beats a pass, so a later pass can't erase them. */
export function reviewOfHead(comments, head, trusted, base = '') {
  const h = String(head ?? '').toLowerCase();
  if (!h) return null;
  const mine = reviewsOf(comments, trusted).filter((r) => r.commit.toLowerCase() === h && r.base === String(base));
  return mine.find((r) => !reviewClean(r)) ?? mine.at(-1) ?? null;
}

/** True when the newest review of `head` found nothing, on both the code and the scope review. */
export const reviewClean = (r) => !!r && r.verdict === 'pass' && r.scope === 'pass';

/** How many fix tries the steward has already spent on this PR. */
export function stewardTries(comments, trusted) {
  return trustedComments(comments, trusted).filter((c) => STEWARD_MARK.test(c.body.trimStart())).length;
}

// ---- senior reviews ----

// The first line of a PR comment by the owner's gh login, exactly: "Senior review: pass (<reviewer>, <model>, commit <the full 40-character sha>)" or "Senior review: fail (...)".
// The comment is not signed: like every marker here, any session on this Mac could write it (see the residual limit above).
// A first line that starts like a senior review but does not fit the form ("pass-with-findings", "failed", no commit) is kept as
// "unreadable" and fails the check: a verdict nobody can place must not leave an older pass standing.
// The first visible line of a comment is a verdict unless it is plainly something else. Its letters alone (case, marks, numbers, spaces,
// tags, entities and invisible characters dropped) are tested: "senior review" at the start, and not "requested/pending/needed", means a verdict.
// A verdict must fit SENIOR_LINE or it is unreadable and fails. A line that starts with ">" quotes someone else and is ignored.
const INVISIBLE = /[\p{Cf}­᠎ᅟᅠㅤﾠ]/gu;
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6}));|&[a-z][a-z0-9]*;/gi;
const visibleFirstLine = (body) => {
  const text = String(body).replace(/<!--[\s\S]*?-->/g, '').replace(ENTITY, (m, d, h) => { const n = d ? +d : h ? parseInt(h, 16) : NaN; return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }).normalize('NFKC').replace(INVISIBLE, '').replace(/<\/?[a-z][^>]*>/gi, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  return text.split('\n').map((l) => l.trim()).find((l) => /[\p{L}\p{N}]/u.test(l) && !/^\[[^\]]+\]:/.test(l)) ?? '';
};
const isSeniorLine = (line) => {
  if (line.startsWith('>')) return false;
  const letters = line.replace(/^[^\p{L}\p{N}\[]*\[[ xX]\]/u, '').replace(/[^\p{L}]/gu, '').toLowerCase();
  return /^senior(?:code)?review/.test(letters) && !/^[^\p{L}]*senior[ \t_-]*(?:code[ \t]+)?reviews?(?:er)?[ \t]+(?:requested|request|pending|needed|wanted|ask)/iu.test(line);
};
// A comment whose first raw line carries markup that may render as nothing ("&...;", "<", "[") and has a verdict in its next lines is unreadable:
// the reader may see the verdict first, and rendering rules are too many to copy.
const hidesVerdict = (body) => {
  const lines = String(body).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5);
  return /[&<\[]/.test(lines[0] ?? '') && lines.slice(1).some((l) => isSeniorLine(visibleFirstLine(l)));
};
const SENIOR_LINE = /^Senior review:[ \t]*(pass|fail)[ \t]*\(([^()\n]*)\)[ \t.]*$/i;
const SENIOR_PAIRS = [
  /^(?:Claude(?: Code)?|fresh session),\s*(?:Claude[ -])?Opus(?:[ -]\d+(?:[.-]\d+)*)?$/i,
  /^(?:Antigravity|AGY|Final Pro Code Reviewer|fresh session),\s*Gemini(?:[ -]\d+(?:\.\d+)*)?[ -]Pro$/i,
  /^Codex,\s*(?:gpt-6|gpt-6\.3-astra)$/i,
];
const LOOKALIKES = { а: 'a', с: 'c', ԁ: 'd', е: 'e', і: 'i', о: 'o', р: 'p', ѕ: 's', х: 'x', у: 'y' };

function seniorIdentity(pair) {
  const folded = pair.normalize('NFKC').toLowerCase().replace(/[^\x00-\x7f]/g, c => LOOKALIKES[c] ?? c);
  const families = familiesIn(folded);
  if (/\b(?:o\d+|astra)\b/.test(folded) && !families.includes('gpt')) families.push('gpt');
  return { families, strong: SENIOR_PAIRS.some(re => re.test(pair)) };
}

/** Senior reviews of the PR, oldest first: {verdict: 'pass' | 'fail' | 'unreadable', commit, families, strong, text}. */
export function seniorReviewsOf(comments, trusted) {
  return trustedComments(comments, trusted)
    .map((c) => ({ body: c.body, shown: visibleFirstLine(c.body), raw: c.body.replace(/^[\s\p{Cf}\u00AD\u180E]+/u, '').split('\n')[0].trim() }))
    .filter(({ shown, body }) => isSeniorLine(shown) || hidesVerdict(body))
    .map(({ shown, raw }) => ({ line: raw, hidden: raw !== shown || !isSeniorLine(shown) }))
    .map(({ line, hidden }) => {
      const text = line.replace(/\s+/g, ' ').slice(0, 160);
      const m = SENIOR_LINE.exec(line);
      const stamp = m?.[2].match(/(?:^|,)[ \t]*commit[ \t]+([0-9a-f]{40})[ \t]*$/i);
      if (hidden || !stamp) return { verdict: 'unreadable', commit: '', families: [], strong: false, text };
      const pair = m[2].slice(0, stamp.index).trim();
      return { verdict: m[1].toLowerCase(), commit: stamp[1].toLowerCase(), ...seniorIdentity(pair), text };
    });
}

/** Whether the request log has an "owed" line naming this PR ("- <date> [<time>] owed | ... <owner/repo#N> ..."). */
export function owedLineFor(text, repo, number) {
  const ref = `${String(repo).toLowerCase()}#${number}`;
  return String(text ?? '').split('\n').some((l) => {
    if (!/^- \d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})? owed\b/.test(l)) return false;
    const low = l.toLowerCase();
    for (let at = low.indexOf(ref); at >= 0; at = low.indexOf(ref, at + 1)) {
      // "megacme/app#7" and "acme/app#70" are other PRs.
      if (!/[\w./-]/.test(low[at - 1] ?? ' ') && !/\d/.test(low[at + ref.length] ?? '')) return true;
    }
    return false;
  });
}

/** The body's "Owner override:" line: {ok, text}. Its form is fixed: "<the owner's words>" (YYYY-MM-DD). <Gemini | Opus> review owed. Null when there is none. */
export function ownerOverride(body) {
  const lines = bodyLines(body, 'Owner override').filter(Boolean);
  if (!lines.length) return null;
  const good = lines.find((l) => /^["\u201c][^"\u201d]{2,}["\u201d][ \t]*\(\d{4}-\d{2}-\d{2}\)\.?[ \t]+(?:gemini|opus)\b[^.]*\breview owed\.?$/i.test(l));
  return { ok: !!good, text: (good ?? lines[0]).replace(/\s+/g, ' ').slice(0, 160) };
}

const REVIEWER_FOR = { claude: 'Antigravity on Gemini Pro', gemini: 'a fresh Opus session', gpt: 'a fresh Opus session or Antigravity on Gemini Pro' };

/**
 * The senior review a risky PR needs: a pass on the head commit by a strong model of a family that did not build it.
 * With the owner's override (the body line, the "owed" line in the request log and the flag on the merge command) a strong review by the builder's own family counts.
 * @returns {{status: 'pass' | 'FAIL' | 'FLAG', note: string, strongPass: boolean}}
 */
export function seniorVerdict({ risk, builder, comments, head, trusted, body, ownerReview = false, owedLogged = null }) {
  const h = String(head ?? '').toLowerCase();
  const h7 = h.slice(0, 7) || 'the head commit';
  const built = builder?.families ?? [];
  const reviews = seniorReviewsOf(comments, trusted);
  const unreadable = reviews.find((r) => r.verdict === 'unreadable');
  if (unreadable) return { status: 'FAIL', note: `risky (${risk}): a "Senior review" comment cannot be read ("${unreadable.text}"). Its first line has to be exactly "Senior review: pass (<reviewer>, <model>, commit <the full 40-character sha>)" or "Senior review: fail (<reviewer>, <model>, commit <the full 40-character sha>)", so its author corrects it`, strongPass: false };
  const onHead = reviews.filter((r) => h && h === r.commit);
  // A fail on the head commit beats any pass on it, whichever came later: only a new commit clears a fail.
  const latest = onHead.find((r) => r.verdict === 'fail') ?? onHead.at(-1) ?? null;
  const fails = reviews.filter((r) => r.verdict === 'fail').length;
  const strongPass = latest?.verdict === 'pass' && latest.strong;
  const otherFamily = strongPass && built.length > 0 && latest.families.length > 0 && latest.families.every((f) => !built.includes(f));
  if (otherFamily) return { status: 'pass', note: `risky (${risk}); built by ${built.join(' and ')}; ${latest.text}`, strongPass };

  let why;
  if (!built.length) why = 'the body does not say who built it, so the other family cannot be named. Add the "Built by:" line';
  else if (built.length > 1) why = `${built.join(' and ')} both built this, so neither can review it alone: the owner decides who reviews`;
  else if (!reviews.length) why = `no "Senior review:" comment yet. Built by ${built[0]}, so ${REVIEWER_FOR[built[0]] ?? 'Opus or Gemini Pro'} runs skills/senior-review/SKILL.md on commit ${h || h7} and posts the verdict as a PR comment`;
  else if (!latest) why = `the senior review was of commit ${reviews.at(-1).commit.slice(0, 7) || '(none named)'} and the head is now ${h7}: review the new commit`;
  else if (latest.verdict === 'fail') why = `the senior review of ${h7} failed: the builder fixes each finding and pushes, then the new commit gets a new senior review`;
  else if (!latest.strong) why = `the senior review of ${h7} names no strong model (Opus, Gemini Pro or an allowed Codex model)`;
  else why = `the senior review of ${h7} is by ${latest.families.join(' and ') || 'an unnamed model'}, and ${built[0]} built it: it has to come from ${REVIEWER_FOR[built[0]] ?? 'the other family'}`;

  const override = ownerOverride(body);
  if (ownerReview && override?.ok && strongPass && fails < 2) {
    // owedLogged is false only when pr-check read the request log and found no "owed" line for this PR.
    if (owedLogged === false) return { status: 'FAIL', note: `risky (${risk}); owner override (${override.text}), but the request log has no "owed" line for this PR. Add it to wiki/topics/owner-requests.md first (skills/cos/reference.md, "Senior review"), so every session start lists the review until the other family has done it`, strongPass };
    return { status: 'FLAG', note: `risky (${risk}); owner override (${override.text}): merging without the other family's review. That review is owed and stays listed by \`cos.mjs coord\` until it is done`, strongPass };
  }
  if (ownerReview && !override) why += '. HARNESS_OWNER_REVIEW=1 also needs an "Owner override:" line in the body: the owner\'s words in quotes, the date, and which review is owed';
  else if (ownerReview && !override.ok) why += '. The "Owner override:" line has to read: "<the owner\'s exact words>" (YYYY-MM-DD). <Gemini | Opus> review owed.';
  else if (ownerReview && latest?.verdict === 'fail') why += '. An owner override never covers a fail on the newest commit: only a new fix commit clears it';
  else if (ownerReview && fails >= 2) why += `. An owner override does not cover a PR with ${fails} failed senior reviews: commit ${h7} waits for the other family's review`;
  else if (ownerReview) why += `. An owner override still needs a fresh strong review of ${h7}: a "Senior review: pass" comment by Opus or Gemini Pro`;
  else if (override) why += '. The body has an "Owner override:" line; it counts only on the one merge command that carries HARNESS_OWNER_REVIEW=1, after the owner\'s typed answer';
  return { status: 'FAIL', note: `risky (${risk}): ${why}`, strongPass };
}

export function reviewMarker({ commit, base, verdict, scope, reviewer }, key = stewardKey({ create: true })) {
  const a = { commit, base: String(base).replace(/\s+/g, ''), verdict, scope, reviewer: String(reviewer).replace(/\s+/g, '-') };
  return `<!-- harness-review commit=${a.commit} base=${a.base} verdict=${a.verdict} scope=${a.scope} reviewer=${a.reviewer} sig=${signed(a, key)} -->`;
}
export const stewardMarker = ({ commit, try: n }) => `<!-- harness-steward commit=${commit} try=${n} -->`;
