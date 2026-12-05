// The `ops` block in projects.json: what a project holds, where it runs and what it costs.
// Every value is 'ask-owner' or null unless a file in the repo or the project's own files proves it.
// Pure parsing and rules only; cos.mjs renders, walls.mjs enforces.

export const ASK = 'ask-owner';
export const CARD = ['yes', 'no', ASK];
export const CAP = ['hard', 'alert-only', 'none', ASK];
export const ALERT = ['yes', 'no', ASK];
export const LIVE = ['yes', 'no', ASK];
export const REAL_DATA = ['yes', 'no', ASK];

const strOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function oneOf(value, allowed, where, field) {
  const v = value === undefined || value === null ? ASK : value;
  if (!allowed.includes(v)) throw new Error(`${where}: ${field} must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)})`);
  return v;
}

function strings(value, where, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`${where}: ${field} must be an array of non-empty strings`);
  return value.map((x) => x.trim());
}

function parseService(s, where, i) {
  const at = `ops.paidServices[${i}]`;
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`${where}: ${at} must be an object`);
  const service = strOrNull(s.service);
  if (!service) throw new Error(`${where}: ${at}.service must be a non-empty string`);
  if (s.plan !== undefined && s.plan !== null && typeof s.plan !== 'string') throw new Error(`${where}: ${at}.plan must be a string`);
  return {
    service,
    plan: strOrNull(s.plan) ?? ASK,
    card: oneOf(s.card, CARD, where, `${at}.card`),
    cap: oneOf(s.cap, CAP, where, `${at}.cap`),
    alert: oneOf(s.alert, ALERT, where, `${at}.alert`),
    alertTo: strOrNull(s.alertTo),
    billingUrl: strOrNull(s.billingUrl),
  };
}

/**
 * @param {unknown} raw the project's `ops` value from projects.json
 * @param {string} where "<file>: projects[i]", for error messages
 * @returns {null | {dataKinds: string[], countries: string[], hostingRegion: string | null, paidServices: object[], backup: {where: string | null, lastRestoreTest: string | null}, alerts: {errors: string | null, uptime: string | null, testAlertReceivedOn: string | null}, runbook: string | null, live: string, realData: string}}
 */
export function parseOps(raw, where) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where}: ops must be an object`);
  if (raw.paidServices !== undefined && !Array.isArray(raw.paidServices)) throw new Error(`${where}: ops.paidServices must be an array`);
  for (const key of ['backup', 'alerts']) {
    if (raw[key] !== undefined && raw[key] !== null && (typeof raw[key] !== 'object' || Array.isArray(raw[key]))) throw new Error(`${where}: ops.${key} must be an object`);
  }
  return {
    dataKinds: strings(raw.dataKinds, where, 'ops.dataKinds'),
    countries: strings(raw.countries, where, 'ops.countries'),
    hostingRegion: strOrNull(raw.hostingRegion),
    paidServices: (raw.paidServices ?? []).map((s, i) => parseService(s, where, i)),
    backup: { where: strOrNull(raw.backup?.where), lastRestoreTest: strOrNull(raw.backup?.lastRestoreTest) },
    alerts: { errors: strOrNull(raw.alerts?.errors), uptime: strOrNull(raw.alerts?.uptime), testAlertReceivedOn: strOrNull(raw.alerts?.testAlertReceivedOn) },
    runbook: strOrNull(raw.runbook),
    live: oneOf(raw.live, LIVE, where, 'ops.live'),
    realData: oneOf(raw.realData, REAL_DATA, where, 'ops.realData'),
  };
}

/**
 * Cost problems for one project, one short string per service that has any. The owner wants $0 beyond the
 * subscription, so a non-free plan is a flag (a free or Hobby plan with no card cannot bill, so it is exempt), a paid service with no cap and no alert recorded is a flag
 * (ask-owner counts as not recorded), and so is an unknown card.
 * @returns {string[]}
 */
export function costFlags(project) {
  const services = project?.ops?.paidServices ?? [];
  return services.flatMap((s) => {
    if ([s.plan, s.card, s.cap, s.alert].every((v) => v === ASK)) return [`${s.service} (nothing recorded)`];
    const why = [];
    const free = ['free', 'hobby'].includes(s.plan.toLowerCase());
    if (s.plan === ASK) why.push('plan not recorded');
    else if (!free) why.push(`paid plan (${s.plan})`);
    if (s.cap === 'alert-only' && s.alert === 'no') why.push('cap alert-only but no alert');
    if (!(free && s.card === 'no') && (s.cap === 'none' || s.cap === ASK) && (s.alert === 'no' || s.alert === ASK)) why.push('no cap or alert');
    if (s.card === 'yes' && s.cap !== 'hard') why.push('card on file, cap not hard');
    else if (s.card === ASK) why.push('card unknown');
    return why.length ? [`${s.service} (${why.join(', ')})`] : [];
  });
}
