import { findHardcodedSecretLocations } from './redactor.ts';
import type {
  AuditedStep,
  AuditedTrigger,
  DataStoreDependency,
  HttpRequestSpec,
  LoadedExport,
  NormalizedStep,
  OAuthDependency,
  ParsedWorkflow,
  PipedreamRawTrigger,
  ProjectAuditReport,
  RiskFinding,
  RiskLevel,
  StepKind,
  TriggerKind,
  WorkflowAuditReport,
} from './types.ts';

export const TOOL_VERSION = '1.0.0';

const RISK_ORDER: Record<RiskLevel, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getTriggerProps(t: PipedreamRawTrigger): Record<string, unknown> {
  if (isRecord(t.configured_props)) return t.configured_props;
  if (isRecord(t.props)) return t.props;
  return {};
}

function inferTriggerKind(t: PipedreamRawTrigger): TriggerKind {
  const rawType = (t.type ?? '').toLowerCase();
  if (rawType === 'http' || rawType === 'webhook') return 'http';
  if (rawType === 'timer' || rawType === 'schedule' || rawType === 'cron') return 'timer';
  if (rawType === 'source' || rawType === 'app' || rawType === 'polling') return 'source';
  if (rawType === 'email') return 'email';
  if (rawType === 'form') return 'form';

  const id = (t.id ?? '').toLowerCase();
  if (id.startsWith('hi_')) return 'http';
  if (id.startsWith('ti_')) return 'timer';
  if (id.startsWith('dc_')) return 'source';

  const props = getTriggerProps(t);
  if (props.cron || props.interval_seconds || props.intervalSeconds || t.timer || t.schedule) {
    return 'timer';
  }
  if (props.http_method || props.custom_response !== undefined || t.http) {
    return 'http';
  }
  return 'unknown';
}

function extractAuthProvisions(obj: unknown, location: string, out: OAuthDependency[]): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => extractAuthProvisions(item, `${location}[${i}]`, out));
    return;
  }
  const rec = obj as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (isRecord(v) && typeof v.authProvisionId === 'string') {
      out.push({
        app: k,
        authProvisionId: v.authProvisionId,
        location: `${location}.${k}`,
      });
    } else if (k === 'authProvisionId' && typeof v === 'string') {
      out.push({
        app: location.split('.').pop() || 'unknown_app',
        authProvisionId: v,
        location,
      });
    } else {
      extractAuthProvisions(v, `${location}.${k}`, out);
    }
  }
}

function extractDataStoreProps(obj: unknown, location: string, out: DataStoreDependency[]): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => extractDataStoreProps(item, `${location}[${i}]`, out));
    return;
  }
  const rec = obj as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (isRecord(v) && typeof v.storeId === 'string') {
      out.push({
        binding: k,
        storeId: v.storeId,
        location: `${location}.${k}`,
      });
    } else {
      extractDataStoreProps(v, `${location}.${k}`, out);
    }
  }
}

function countRedactedPlaceholders(obj: unknown): number {
  if (typeof obj === 'string') {
    return obj.trim() === '<redacted>' ? 1 : 0;
  }
  if (Array.isArray(obj)) {
    return obj.reduce<number>((sum, item) => sum + countRedactedPlaceholders(item), 0);
  }
  if (isRecord(obj)) {
    return Object.values(obj).reduce<number>((sum, val) => sum + countRedactedPlaceholders(val), 0);
  }
  return 0;
}

function extractEnvVars(code: string): string[] {
  const vars = new Set<string>();
  const patterns = [
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /process\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
    /os\.environ\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
    /os\.environ\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
    /os\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  ];
  for (const regex of patterns) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(code)) !== null) {
      vars.add(m[1]);
    }
  }
  return [...vars].sort();
}

function extractFlowHelpers(code: string): string[] {
  const helpers = new Set<string>();
  const regex = /\$\.flow\.([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(code)) !== null) {
    helpers.add(`$.flow.${m[1]}`);
  }
  return [...helpers].sort();
}

function extractSendHelpers(code: string): string[] {
  const helpers = new Set<string>();
  const regex = /\$\.send\.([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(code)) !== null) {
    helpers.add(`$.send.${m[1]}`);
  }
  return [...helpers].sort();
}

function extractStepRefs(text: string): string[] {
  const refs = new Set<string>();
  const regex = /\bsteps\.([A-Za-z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    refs.add(m[1]);
  }
  return [...refs].sort();
}

function extractExternalUrls(text: string): string[] {
  const urls = new Set<string>();
  const regex = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const cleaned = m[0].replace(/[),.;'"]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.hostname === 'example.com' || parsed.hostname.endsWith('.example.com')) continue;
      if (parsed.hostname === 'pipedream.com' && parsed.pathname.startsWith('/docs')) continue;
      urls.add(`${parsed.origin}${parsed.pathname}`);
    } catch {
      // Ignore malformed template URLs
    }
  }
  return [...urls].sort();
}

function inferStepKind(step: NormalizedStep): StepKind {
  const t = step.type.toLowerCase();
  const key = step.usesKey.toLowerCase();
  if (t.includes('control') || t === 'if' || t === 'switch' || t === 'branch' || t === 'loop') {
    return 'control_flow';
  }
  if (t === 'codecell' || t === 'code' || step.code.length > 0 || key.startsWith('./')) {
    return 'code';
  }
  if (
    key.startsWith('http-')
    || key.includes('send_http_request')
    || key.includes('custom_request')
    || key.startsWith('http@')
  ) {
    return 'http_action';
  }
  if (key.includes('-') || key.includes('@') || t.includes('action')) {
    return 'app_action';
  }
  return 'unknown';
}

function extractHttpSpec(step: NormalizedStep): HttpRequestSpec | null {
  const p = step.props;
  const httpConfig = isRecord(p.httpRequest) ? p.httpRequest : p;
  const url = typeof httpConfig.url === 'string' ? httpConfig.url : '';
  if (!url) return null;

  const methodRaw = typeof httpConfig.method === 'string' ? httpConfig.method : 'GET';
  const headers: Record<string, string> = {};
  let hasAuthHeader = false;

  if (isRecord(httpConfig.headers)) {
    for (const [hk, hv] of Object.entries(httpConfig.headers)) {
      if (typeof hv === 'string') {
        if (/^(authorization|x-api-key|api-key|cookie)$/i.test(hk)) {
          hasAuthHeader = true;
          headers[hk] = '<REDACTED_SET_IN_TARGET_CREDENTIAL>';
        } else {
          headers[hk] = hv === '<redacted>' ? '<REDACTED>' : hv;
        }
      }
    }
  }

  let bodyHint: string | null = null;
  if (httpConfig.body !== undefined) {
    bodyHint = typeof httpConfig.body === 'string'
      ? (httpConfig.body.length > 160 ? `${httpConfig.body.slice(0, 160)}...` : httpConfig.body)
      : 'JSON object body (inspect source export)';
  } else if (httpConfig.data !== undefined) {
    bodyHint = 'Request data payload (inspect source export)';
  }

  return {
    method: methodRaw.toUpperCase(),
    url,
    headers,
    hasAuthHeader,
    bodyHint,
  };
}

function auditTrigger(t: PipedreamRawTrigger, idx: number): AuditedTrigger {
  const kind = inferTriggerKind(t);
  const props = getTriggerProps(t);
  const timerObj = isRecord(t.timer) ? t.timer : isRecord(t.schedule) ? t.schedule : isRecord(props.timer) ? props.timer : {};
  const httpObj = isRecord(t.http) ? t.http : {};
  const id = (typeof t.id === 'string' && t.id) || `trigger_${idx + 1}`;
  const name = (typeof t.name === 'string' && t.name)
    || (typeof t.namespace === 'string' && t.namespace)
    || `Trigger ${idx + 1} (${kind})`;

  const auths: OAuthDependency[] = [];
  extractAuthProvisions(props, `triggers[${idx}].props`, auths);

  const notes: string[] = [];
  let method: string | undefined;
  let customResponse: boolean | undefined;
  let cron: string | undefined;
  let timezone: string | undefined;
  let intervalSeconds: number | undefined;
  let sourceApp: string | undefined;
  let migrationTarget = 'Manual trigger review required';

  if (kind === 'http') {
    method = typeof props.http_method === 'string'
      ? props.http_method
      : typeof httpObj.method === 'string'
        ? httpObj.method
        : 'POST';
    customResponse = Boolean(props.custom_response ?? httpObj.custom_response);
    migrationTarget = 'n8n Webhook node / Cloudflare Workers fetch()';
    notes.push('Update external webhook senders from *.m.pipedream.net to the new target endpoint URL.');
    if (customResponse) {
      notes.push('Custom HTTP response enabled; wire Respond to Webhook node (n8n) or return Response() (Workers).');
    }
  } else if (kind === 'timer') {
    cron = typeof props.cron === 'string'
      ? props.cron
      : typeof timerObj.cron === 'string'
        ? timerObj.cron
        : undefined;
    timezone = typeof props.timezone === 'string'
      ? props.timezone
      : typeof timerObj.timezone === 'string'
        ? timerObj.timezone
        : undefined;
    const rawInterval = props.interval_seconds ?? props.intervalSeconds ?? timerObj.interval_seconds ?? timerObj.intervalSeconds;
    if (typeof rawInterval === 'number' && Number.isFinite(rawInterval)) {
      intervalSeconds = rawInterval;
    }
    migrationTarget = 'n8n Schedule Trigger / Cloudflare Workers Cron Trigger';
    if (!cron && !intervalSeconds) {
      notes.push('Exact cron/interval not specified in export; confirm cadence before activating.');
    }
  } else if (kind === 'source') {
    const key = typeof t.uses === 'string'
      ? t.uses
      : isRecord(t.uses) && typeof t.uses.key === 'string'
        ? t.uses.key
        : typeof t.component_key === 'string'
          ? t.component_key
          : typeof t.key === 'string'
            ? t.key
            : 'app_event_source';
    sourceApp = key.split(/[-@]/)[0] || key;
    migrationTarget = 'Native n8n app trigger or scheduled polling Worker (requires fresh OAuth)';
    notes.push(`App polling/webhook source "${key}" must be re-created and re-authenticated in target platform.`);
  } else if (kind === 'email') {
    migrationTarget = 'Cloudflare Email Routing Worker or n8n Email Trigger (IMAP)';
    notes.push('Inbound Pipedream email addresses are decommissioned; configure new MX/routing target.');
  } else if (kind === 'form') {
    migrationTarget = 'n8n Form Trigger or static form -> Webhook/Worker';
    notes.push('Rebuild form schema and redirect target.');
  } else {
    notes.push('Unrecognized trigger schema; verify manually against original Pipedream export.');
  }

  if (auths.length > 0) {
    notes.push(`Contains ${auths.length} redacted OAuth/account reference(s) (authProvisionId) requiring re-auth.`);
  }

  return {
    id,
    name,
    kind,
    disabled: Boolean(t.disabled),
    method,
    customResponse,
    cron,
    timezone,
    intervalSeconds,
    sourceApp,
    authProvisionIds: [...new Set(auths.map((a) => a.authProvisionId))],
    migrationTarget,
    notes,
  };
}

function auditStep(step: NormalizedStep, index: number): AuditedStep {
  const kind = inferStepKind(step);
  const propsJson = JSON.stringify(step.props);
  const codeAndProps = `${step.code}\n${propsJson}`;

  const envVars = extractEnvVars(step.code);
  const oauthApps: OAuthDependency[] = [];
  extractAuthProvisions(step.props, `steps[${index}].props`, oauthApps);

  // Detect `this.<app>.$auth` references inside code even when props were stripped
  const authCodeMatches = new Set<string>();
  const authRegex = /this\.([A-Za-z_][A-Za-z0-9_]*)\.\$auth\b/g;
  let am: RegExpExecArray | null;
  while ((am = authRegex.exec(step.code)) !== null) {
    authCodeMatches.add(am[1]);
  }
  for (const appName of authCodeMatches) {
    if (!oauthApps.some((o) => o.app === appName)) {
      oauthApps.push({
        app: appName,
        authProvisionId: 'unknown_in_code',
        location: `steps[${index}].code (this.${appName}.$auth)`,
      });
    }
  }

  const dataStores: DataStoreDependency[] = [];
  extractDataStoreProps(step.props, `steps[${index}].props`, dataStores);

  // Detect `this.<store>.get/set/has/delete/keys` usage in code
  const dsRegex = /this\.([A-Za-z_][A-Za-z0-9_]*)\.(?:get|set|has|delete|keys)\s*\(/g;
  let dm: RegExpExecArray | null;
  while ((dm = dsRegex.exec(step.code)) !== null) {
    const binding = dm[1];
    if (/^(axios|fetch|http|headers|map|cache)$/i.test(binding)) continue;
    if (!dataStores.some((d) => d.binding === binding)) {
      dataStores.push({
        binding,
        storeId: 'unspecified_store',
        location: `steps[${index}].code (this.${binding}.*)`,
      });
    }
  }

  const flowHelpers = extractFlowHelpers(step.code);
  const usesRespond = /\$\.respond\s*\(/.test(step.code);
  const usesFiles = /\$\.files\b/.test(step.code);
  const usesServiceDb = /\$\.service\.db\b/.test(step.code);
  const usesSendHelpers = extractSendHelpers(step.code);
  const externalWebhooks = extractExternalUrls(codeAndProps);
  const stepReferences = extractStepRefs(codeAndProps).filter((r) => r !== step.name);
  const redactedSecretCount = countRedactedPlaceholders(step.props);
  const redactedSecretsFound: string[] = [];
  if (redactedSecretCount > 0) {
    redactedSecretsFound.push(`${redactedSecretCount} <redacted> placeholder(s) in props`);
  }

  const httpSpec = kind === 'http_action' ? extractHttpSpec(step) : null;

  let migrationNote = 'Review manually.';
  if (kind === 'code' && step.lang === 'node') {
    migrationNote = 'Portable JS logic; adapt `defineComponent`, `steps.*`, and `$.*` helpers to target runtime.';
  } else if (kind === 'code' && step.lang === 'python') {
    migrationNote = 'Python step: usable in n8n Code (Python) if self-hosted, or rewrite to JS/TS for Cloudflare Workers.';
  } else if (kind === 'http_action') {
    migrationNote = 'Direct mapping to n8n HTTP Request node or Workers fetch(). Re-bind auth headers securely.';
  } else if (kind === 'app_action') {
    migrationNote = `Pre-built Pipedream action "${step.usesKey || step.name}" has no auto-importer; swap with native n8n node or REST API call + fresh OAuth.`;
  } else if (kind === 'control_flow') {
    migrationNote = 'Control-flow branch step; inspect deployments and rebuild IF/Switch routing manually.';
  }

  if (step.inDeploymentBranch) {
    migrationNote += ` (Located inside deployment branch "${step.inDeploymentBranch}".)`;
  }

  return {
    index,
    name: step.name,
    kind,
    lang: step.lang,
    runtime: step.runtimeRaw || step.lang,
    componentKey: step.usesKey,
    disabled: step.disabled,
    inBranch: step.inDeploymentBranch,
    hasInlineCode: step.code.length > 0,
    envVars,
    oauthApps,
    dataStores,
    flowHelpers,
    usesRespond,
    usesFiles,
    usesServiceDb,
    usesSendHelpers,
    externalWebhooks,
    stepReferences,
    redactedSecretsFound,
    httpSpec,
    migrationNote,
  };
}

function scoreRisk(
  triggers: AuditedTrigger[],
  steps: AuditedStep[],
  potentialHardcodedSecrets: string[],
): WorkflowAuditReport['risk'] {
  const findings: RiskFinding[] = [];
  let score = 0;

  const uniqueOAuth = new Set(steps.flatMap((s) => s.oauthApps.map((o) => `${o.app}:${o.authProvisionId}`)));
  const triggerAuths = triggers.flatMap((t) => t.authProvisionIds);
  const totalAuthCount = uniqueOAuth.size + new Set(triggerAuths).size;

  const uniqueStores = new Set(steps.flatMap((s) => s.dataStores.map((d) => `${d.binding}:${d.storeId}`)));
  const allEnv = new Set(steps.flatMap((s) => s.envVars));
  const allFlow = new Set(steps.flatMap((s) => s.flowHelpers));
  const appActions = steps.filter((s) => s.kind === 'app_action');
  const pythonSteps = steps.filter((s) => s.lang === 'python');
  const branchSteps = steps.filter((s) => s.inBranch !== null || s.kind === 'control_flow');
  const sourceTriggers = triggers.filter((t) => t.kind === 'source');
  const usesFiles = steps.some((s) => s.usesFiles);
  const usesServiceDb = steps.some((s) => s.usesServiceDb);

  if (potentialHardcodedSecrets.length > 0) {
    score += 35;
    findings.push({
      code: 'HARDCODED_SECRET_RISK',
      severity: 'CRITICAL',
      message: `Detected ${potentialHardcodedSecrets.length} potential literal secret(s) (values masked).`,
      recommendation: 'Rotate compromised keys immediately and move them into n8n Credentials or Wrangler secrets.',
    });
  }

  if (totalAuthCount > 0) {
    const delta = Math.min(30, totalAuthCount * 10);
    score += delta;
    findings.push({
      code: 'OAUTH_REAUTH_REQUIRED',
      severity: totalAuthCount >= 3 ? 'HIGH' : 'MEDIUM',
      message: `${totalAuthCount} OAuth/connected-account binding(s) are stripped from Pipedream exports.`,
      recommendation: 'Re-authorize each account manually in n8n Credentials or OAuth token store before 2027-04-30 data deletion.',
    });
  }

  if (uniqueStores.size > 0 || usesServiceDb) {
    score += 18;
    findings.push({
      code: 'STATEFUL_DATA_STORE',
      severity: 'HIGH',
      message: `Uses ${uniqueStores.size} Data Store binding(s)${usesServiceDb ? ' plus legacy $.service.db' : ''}. Export JSON excludes stored data.`,
      recommendation: 'Dump state before 2027-04-30 and migrate to Cloudflare KV/D1, Postgres, or Redis.',
    });
  }

  if (usesFiles) {
    score += 12;
    findings.push({
      code: 'FILE_STORE_DEPENDENCY',
      severity: 'HIGH',
      message: 'Workflow references $.files (Pipedream File Store), which is excluded from workflow JSON exports.',
      recommendation: 'Back up File Store objects separately and map to Cloudflare R2 / S3.',
    });
  }

  if (allFlow.size > 0) {
    score += 12;
    findings.push({
      code: 'FLOW_CONTROL_HELPERS',
      severity: 'MEDIUM',
      message: `Uses Pipedream-only control helpers: ${[...allFlow].join(', ')}.`,
      recommendation: 'Replace $.flow.exit with early return/IF branch; replace $.flow.delay/rerun with n8n Wait or Cloudflare Queues/Workflows.',
    });
  }

  if (sourceTriggers.length > 0) {
    score += 15;
    findings.push({
      code: 'APP_POLLING_TRIGGER',
      severity: 'MEDIUM',
      message: `${sourceTriggers.length} app polling/event source trigger(s) cannot be converted automatically.`,
      recommendation: 'Recreate with native n8n trigger node or scheduled polling Worker.',
    });
  }

  if (appActions.length > 0) {
    score += Math.min(20, appActions.length * 6);
    findings.push({
      code: 'PREBUILT_APP_ACTIONS',
      severity: appActions.length >= 3 ? 'HIGH' : 'MEDIUM',
      message: `${appActions.length} pre-built Pipedream action step(s) require node or REST API replacement.`,
      recommendation: 'Swap each component using explicit TODO sticky notes in the generated n8n skeleton.',
    });
  }

  if (pythonSteps.length > 0) {
    score += 10;
    findings.push({
      code: 'PYTHON_RUNTIME_STEPS',
      severity: 'MEDIUM',
      message: `${pythonSteps.length} Python code step(s) detected.`,
      recommendation: 'Target self-hosted n8n Python Code nodes or port logic to TypeScript for Cloudflare Workers.',
    });
  }

  if (branchSteps.length > 0) {
    score += 12;
    findings.push({
      code: 'DEPLOYMENT_BRANCHES',
      severity: 'MEDIUM',
      message: `${branchSteps.length} step(s) live in control-flow/deployment branches whose exact branch condition may not appear in JSON.`,
      recommendation: 'Verify conditional routing against exported logic and wire IF/Switch edges manually.',
    });
  }

  if (allEnv.size > 0) {
    score += Math.min(10, allEnv.size * 2);
    findings.push({
      code: 'MISSING_ENV_VARS',
      severity: 'LOW',
      message: `References ${allEnv.size} environment variable(s) not included in the export: ${[...allEnv].join(', ')}.`,
      recommendation: 'Populate values via .dev.vars / `wrangler secret put` or n8n environment/credentials.',
    });
  }

  const boundedScore = Math.min(100, score);
  const level: RiskLevel =
    boundedScore >= 65 || potentialHardcodedSecrets.length > 0
      ? 'CRITICAL'
      : boundedScore >= 40
        ? 'HIGH'
        : boundedScore >= 18
          ? 'MEDIUM'
          : 'LOW';

  let suggestedTier: WorkflowAuditReport['risk']['suggestedTier'];
  if (boundedScore >= 55 || uniqueStores.size >= 2 || branchSteps.length >= 2) {
    suggestedTier = {
      name: 'Complex Multi-Step Migration',
      priceRangeUsd: '$350-$400',
      rationale: 'Multiple stateful dependencies, OAuth re-binds, Python/branch logic, or >4 non-trivial steps.',
    };
  } else if (boundedScore >= 25 || totalAuthCount >= 1 || appActions.length >= 1) {
    suggestedTier = {
      name: 'Standard Workflow Migration',
      priceRangeUsd: '$220-$320',
      rationale: 'Requires OAuth/env rewiring, state mapping, or replacing pre-built Pipedream app actions.',
    };
  } else {
    suggestedTier = {
      name: 'Starter Lightweight Migration',
      priceRangeUsd: '$150-$190',
      rationale: 'Mostly stateless HTTP/Cron + portable JS code suitable for quick n8n or Cloudflare Workers port.',
    };
  }

  return { score: boundedScore, level, findings, suggestedTier };
}

export function auditWorkflow(wf: ParsedWorkflow): WorkflowAuditReport {
  const auditedTriggers = wf.triggers.map((t, i) => auditTrigger(t, i));
  const auditedSteps = wf.steps.map((s, i) => auditStep(s, i));

  const secretLocations = new Set<string>();
  wf.steps.forEach((step, i) => {
    findHardcodedSecretLocations(step.props, `steps[${i}].props`, secretLocations);
    findHardcodedSecretLocations(step.code, `steps[${i}].code`, secretLocations);
  });
  wf.triggers.forEach((t, i) => {
    findHardcodedSecretLocations(getTriggerProps(t), `triggers[${i}].props`, secretLocations);
  });
  const potentialHardcodedSecrets = [...secretLocations].sort();

  const envVars = [...new Set(auditedSteps.flatMap((s) => s.envVars))].sort();
  const oauthApps: OAuthDependency[] = [];
  const seenOAuth = new Set<string>();
  for (const s of auditedSteps) {
    for (const o of s.oauthApps) {
      const k = `${o.app}|${o.authProvisionId}`;
      if (!seenOAuth.has(k)) {
        seenOAuth.add(k);
        oauthApps.push(o);
      }
    }
  }
  const dataStores: DataStoreDependency[] = [];
  const seenStore = new Set<string>();
  for (const s of auditedSteps) {
    for (const d of s.dataStores) {
      const k = `${d.binding}|${d.storeId}`;
      if (!seenStore.has(k)) {
        seenStore.add(k);
        dataStores.push(d);
      }
    }
  }

  const flowHelpers = [...new Set(auditedSteps.flatMap((s) => s.flowHelpers))].sort();
  const externalWebhooks = [...new Set(auditedSteps.flatMap((s) => s.externalWebhooks))].sort();
  const redactedSecretCount = auditedSteps.reduce(
    (sum, s) => sum + (s.redactedSecretsFound.length > 0 ? parseInt(s.redactedSecretsFound[0], 10) || 0 : 0),
    0,
  );

  const risk = scoreRisk(auditedTriggers, auditedSteps, potentialHardcodedSecrets);

  return {
    workflowId: wf.workflowId,
    name: wf.name,
    schema: wf.schema,
    sourcePath: wf.sourcePath,
    inactive: wf.inactive,
    triggers: auditedTriggers,
    steps: auditedSteps,
    summary: {
      triggerCount: auditedTriggers.length,
      stepCount: auditedSteps.length,
      codeStepCount: auditedSteps.filter((s) => s.kind === 'code').length,
      nodeStepCount: auditedSteps.filter((s) => s.kind === 'code' && s.lang === 'node').length,
      pythonStepCount: auditedSteps.filter((s) => s.kind === 'code' && s.lang === 'python').length,
      appActionCount: auditedSteps.filter((s) => s.kind === 'app_action').length,
      httpActionCount: auditedSteps.filter((s) => s.kind === 'http_action').length,
      branchStepCount: auditedSteps.filter((s) => s.inBranch !== null).length,
      envVars,
      oauthApps,
      dataStores,
      flowHelpers,
      externalWebhooks,
      usesRespond: auditedSteps.some((s) => s.usesRespond) || auditedTriggers.some((t) => Boolean(t.customResponse)),
      usesFiles: auditedSteps.some((s) => s.usesFiles),
      usesServiceDb: auditedSteps.some((s) => s.usesServiceDb),
      redactedSecretCount,
      potentialHardcodedSecrets,
    },
    risk,
    warnings: [...wf.parseWarnings],
  };
}

export function auditExport(loaded: LoadedExport): ProjectAuditReport {
  const workflows = loaded.workflows.map(auditWorkflow);
  let highestRisk: RiskLevel = 'LOW';
  for (const wf of workflows) {
    if (RISK_ORDER[wf.risk.level] > RISK_ORDER[highestRisk]) {
      highestRisk = wf.risk.level;
    }
  }

  const skippedInManifest = loaded.manifest?.workflows
    ? loaded.manifest.workflows.filter((w) => w.status && w.status !== 'exported').length
    : 0;

  return {
    generatedAt: new Date().toISOString(),
    toolVersion: TOOL_VERSION,
    inputPath: loaded.rootPath,
    manifest: loaded.manifest,
    manifestIssues: loaded.manifestIssues,
    workflows,
    totals: {
      workflowCount: workflows.length,
      highestRisk,
      uniqueEnvVars: [...new Set(workflows.flatMap((w) => w.summary.envVars))].sort(),
      uniqueOAuthApps: [...new Set(workflows.flatMap((w) => w.summary.oauthApps.map((o) => o.app)))].sort(),
      uniqueDataStores: [...new Set(workflows.flatMap((w) => w.summary.dataStores.map((d) => `${d.binding}:${d.storeId}`)))].sort(),
      totalExternalWebhooks: new Set(workflows.flatMap((w) => w.summary.externalWebhooks)).size,
      skippedInManifest,
    },
  };
}
