import { redactSecrets } from './redactor.ts';
import type {
  ParsedWorkflow,
  WorkerSkeletonResult,
  WorkflowAuditReport,
} from './types.ts';

function toSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'pipedream-worker';
}

function toBindingName(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^_+/, '');
  return cleaned || 'DATA_STORE';
}

function toSafeIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (/^[0-9]/.test(cleaned)) return `step_${cleaned}`;
  return cleaned || 'stepFn';
}

export function generateWorkerSkeleton(
  parsed: ParsedWorkflow,
  audit: WorkflowAuditReport,
): WorkerSkeletonResult {
  const slug = toSlug(audit.name || audit.workflowId);
  const warnings: string[] = [];

  const hasHttp = audit.triggers.some((t) => t.kind === 'http');
  const timerTriggers = audit.triggers.filter((t) => t.kind === 'timer');
  const hasCron = timerTriggers.length > 0;
  const hasSource = audit.triggers.some((t) => t.kind === 'source');
  const hasPython = audit.summary.pythonStepCount > 0;
  const hasOAuth = audit.summary.oauthApps.length > 0;
  const hasDataStore = audit.summary.dataStores.length > 0 || audit.summary.usesServiceDb;
  const hasFiles = audit.summary.usesFiles;

  if (hasSource) {
    warnings.push('App polling/source trigger cannot run natively in Workers without re-implementing polling on a Cron Trigger.');
  }
  if (hasPython) {
    warnings.push('Python step(s) detected; port them to TypeScript or run them on an external service/n8n.');
  }
  if (hasOAuth) {
    warnings.push(`OAuth account(s) must be re-authenticated and stored via \`wrangler secret put\`: ${audit.summary.oauthApps.map((o) => o.app).join(', ')}.`);
  }
  if (hasDataStore) {
    warnings.push('Data Store contents are excluded from Pipedream exports; migrate records into KV or D1 before cutover.');
  }
  if (hasFiles) {
    warnings.push('File Store ($.files) detected; add an R2 bucket binding manually.');
  }

  const compatibility: WorkerSkeletonResult['compatibility'] =
    hasPython || (hasSource && audit.summary.appActionCount >= 3)
      ? 'NOT_RECOMMENDED_AS_SINGLE_WORKER'
      : hasOAuth || hasDataStore || audit.summary.appActionCount > 0 || hasFiles || audit.summary.flowHelpers.length > 0
        ? 'PARTIAL_MANUAL_STEPS'
        : 'READY_WITH_ENV_FILL';

  const kvBindings: string[] = [];
  const d1Bindings: string[] = [];
  const envInterfaceLines: string[] = [];
  const usedBindings = new Set<string>();

  for (const ds of audit.summary.dataStores) {
    let b = toBindingName(ds.binding);
    if (usedBindings.has(b)) b = `${b}_${toBindingName(ds.storeId)}`;
    usedBindings.add(b);
    kvBindings.push(b);
    envInterfaceLines.push(`  // Pipedream Data Store "${ds.storeId}" (${ds.binding}) — swap to D1 if relational queries needed`);
    envInterfaceLines.push(`  ${b}: KVNamespaceLike;`);
  }

  if (audit.summary.usesServiceDb) {
    d1Bindings.push('STATE_DB');
    envInterfaceLines.push('  // Legacy $.service.db — dump JSON before 2027-04-30 and migrate to D1');
    envInterfaceLines.push('  STATE_DB: D1DatabaseLike;');
  }

  if (hasFiles) {
    envInterfaceLines.push('  // TODO: Attach Cloudflare R2Bucket binding for $.files migration');
  }

  for (const envName of audit.summary.envVars) {
    envInterfaceLines.push(`  ${envName}: string;`);
  }

  const oauthSecretPlaceholders = audit.summary.oauthApps.map(
    (o) => `${toBindingName(o.app)}_ACCESS_TOKEN`,
  );
  for (const secretName of [...new Set(oauthSecretPlaceholders)]) {
    if (!audit.summary.envVars.includes(secretName)) {
      envInterfaceLines.push(`  // TODO: Re-auth OAuth & set with \`wrangler secret put ${secretName}\``);
      envInterfaceLines.push(`  ${secretName}?: string;`);
    }
  }

  const cronExpressions = timerTriggers
    .map((t) => t.cron)
    .filter((c): c is string => Boolean(c));
  if (hasCron && cronExpressions.length === 0) {
    cronExpressions.push('0 * * * *');
    warnings.push('Timer trigger lacked explicit cron expression; defaulted to hourly "0 * * * *" in wrangler.toml.');
  }

  const stepFnBlocks = audit.steps.map((step, idx) => {
    const fnName = `runStep_${idx + 1}_${toSafeIdentifier(step.name)}`;
    const rawCode = redactSecrets(parsed.steps[idx]?.code ?? '');
    const lines: string[] = [
      `async function ${fnName}(ctx: WorkflowContext): Promise<unknown> {`,
      `  // Pipedream step: "${step.name}" (kind=${step.kind}, runtime=${step.runtime}${step.inBranch ? `, branch=${step.inBranch}` : ''})`,
    ];

    if (step.kind === 'http_action' && step.httpSpec) {
      const safeUrl = JSON.stringify(redactSecrets(step.httpSpec.url));
      const method = JSON.stringify(step.httpSpec.method);
      lines.push(`  const headers: Record<string, string> = {};`);
      if (step.httpSpec.hasAuthHeader) {
        lines.push(`  // TODO: Set secret header from ctx.env (NEVER hardcode tokens)`);
      }
      lines.push(`  const res = await fetch(${safeUrl}, {`);
      lines.push(`    method: ${method},`);
      lines.push(`    headers,`);
      if (!['GET', 'HEAD'].includes(step.httpSpec.method)) {
        lines.push(`    body: JSON.stringify(ctx.triggerEvent),`);
      }
      lines.push(`  });`);
      lines.push(`  return { status: res.status, body: await res.text() };`);
    } else if (step.kind === 'code' && step.lang === 'node') {
      if (step.envVars.length > 0) {
        lines.push(`  // TODO: Replace process.env.* with ctx.env.* (${step.envVars.join(', ')})`);
      }
      if (step.dataStores.length > 0) {
        lines.push(`  // TODO: Replace Data Store calls with ctx.env.<KV_BINDING>.get()/put() (${step.dataStores.map((d) => d.storeId).join(', ')})`);
      }
      if (step.flowHelpers.length > 0) {
        lines.push(`  // TODO: Replace ${step.flowHelpers.join(', ')} (early return for exit, Queues/Workflows for delay/rerun)`);
      }
      if (rawCode) {
        lines.push('  /* Original Pipedream Node code (adapt before deploying):');
        for (const l of rawCode.split(/\r?\n/)) {
          lines.push(`  ${l.replace(/\*\//g, '* /')}`);
        }
        lines.push('  */');
      }
      lines.push(`  return { step: ${JSON.stringify(step.name)}, status: 'TODO_PORT_LOGIC', inputKeys: Object.keys(ctx.steps) };`);
    } else {
      lines.push(`  // TODO: Manually port ${step.kind} "${step.componentKey || step.name}"`);
      if (step.oauthApps.length > 0) {
        lines.push(`  // TODO: OAuth required -> ${step.oauthApps.map((o) => `${o.app} (${o.authProvisionId})`).join(', ')}`);
      }
      lines.push(`  return { step: ${JSON.stringify(step.name)}, status: 'TODO_MANUAL_IMPLEMENTATION' };`);
    }

    lines.push(`}`);
    return { fnName, stepName: step.name, code: lines.join('\n'), skipInChain: step.inBranch !== null };
  });

  const pipelineCalls = stepFnBlocks
    .filter((b) => !b.skipInChain)
    .map((b) => `  ctx.steps[${JSON.stringify(b.stepName)}] = await ${b.fnName}(ctx);`);

  const skippedBranchComments = stepFnBlocks
    .filter((b) => b.skipInChain)
    .map((b) => `  // Branch step skipped from main chain (re-wire condition): await ${b.fnName}(ctx);`);

  const workerCode = [
    `// Generated by pipedream-migration-kit — Cloudflare Workers TypeScript skeleton`,
    `// Source workflow: ${audit.name} (${audit.workflowId})`,
    `// Risk level: ${audit.risk.level} (${audit.risk.score}/100)`,
    `// No real credentials or tokens are included. Use \`wrangler secret put\` for secrets.`,
    '',
    `interface KVNamespaceLike {`,
    `  get(key: string): Promise<string | null>;`,
    `  put(key: string, value: string): Promise<void>;`,
    `  delete(key: string): Promise<void>;`,
    `}`,
    '',
    `interface D1DatabaseLike {`,
    `  prepare(query: string): { bind(...values: unknown[]): { all(): Promise<unknown>; run(): Promise<unknown> } };`,
    `}`,
    '',
    `export interface Env {`,
    ...(envInterfaceLines.length > 0 ? envInterfaceLines : ['  // Add secrets/bindings here as needed']),
    `}`,
    '',
    `interface WorkflowContext {`,
    `  env: Env;`,
    `  triggerEvent: Record<string, unknown>;`,
    `  steps: Record<string, unknown>;`,
    `}`,
    '',
    ...stepFnBlocks.map((b) => `${b.code}\n`),
    `async function executeWorkflow(env: Env, triggerEvent: Record<string, unknown>): Promise<WorkflowContext> {`,
    `  const ctx: WorkflowContext = { env, triggerEvent, steps: {} };`,
    ...(pipelineCalls.length > 0 ? pipelineCalls : ['  // No sequential steps found in export']),
    ...skippedBranchComments,
    `  return ctx;`,
    `}`,
    '',
    `export default {`,
    ...(hasHttp || (!hasCron)
      ? [
          `  async fetch(request: Request, env: Env): Promise<Response> {`,
          `    const url = new URL(request.url);`,
          `    if (url.pathname === '/health') {`,
          `      return Response.json({ ok: true, workflow: ${JSON.stringify(audit.workflowId)} });`,
          `    }`,
          `    const bodyText = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();`,
          `    let parsedBody: unknown = bodyText;`,
          `    try { parsedBody = bodyText ? JSON.parse(bodyText) : null; } catch { /* keep raw text */ }`,
          `    const ctx = await executeWorkflow(env, {`,
          `      method: request.method,`,
          `      path: url.pathname,`,
          `      query: Object.fromEntries(url.searchParams.entries()),`,
          `      body: parsedBody,`,
          `    });`,
          `    return Response.json({ ok: true, workflow: ${JSON.stringify(audit.workflowId)}, stepsCompleted: Object.keys(ctx.steps) });`,
          `  },`,
        ]
      : []),
    ...(hasCron
      ? [
          `  async scheduled(controller: { cron: string; scheduledTime: number }, env: Env): Promise<void> {`,
          `    await executeWorkflow(env, {`,
          `      cron: controller.cron,`,
          `      scheduledTime: controller.scheduledTime,`,
          `    });`,
          `  },`,
        ]
      : []),
    `};`,
    '',
  ].join('\n');

  const wranglerLines: string[] = [
    `name = "${slug}"`,
    `main = "index.ts"`,
    `compatibility_date = "2026-12-01"`,
    '',
  ];

  if (hasCron) {
    wranglerLines.push('[triggers]');
    wranglerLines.push(`crons = [${cronExpressions.map((c) => JSON.stringify(c)).join(', ')}]`);
    wranglerLines.push('');
  }

  for (const b of kvBindings) {
    wranglerLines.push('[[kv_namespaces]]');
    wranglerLines.push(`binding = "${b}"`);
    wranglerLines.push(`id = "REPLACE_WITH_KV_NAMESPACE_ID"`);
    wranglerLines.push('');
  }

  for (const b of d1Bindings) {
    wranglerLines.push('[[d1_databases]]');
    wranglerLines.push(`binding = "${b}"`);
    wranglerLines.push(`database_name = "${slug}-state"`);
    wranglerLines.push(`database_id = "REPLACE_WITH_D1_DATABASE_ID"`);
    wranglerLines.push('');
  }

  wranglerLines.push('# Secrets (DO NOT commit real values into wrangler.toml):');
  for (const envName of [...new Set([...audit.summary.envVars, ...oauthSecretPlaceholders])]) {
    wranglerLines.push(`# wrangler secret put ${envName}`);
  }

  const devVarsLines = [
    '# Local development template (.dev.vars) — never commit real values',
    ...[...new Set([...audit.summary.envVars, ...oauthSecretPlaceholders])].map((k) => `${k}=REPLACE_ME`),
    '',
  ];

  const guideLines = [
    `# Cloudflare Workers Migration Guide: ${audit.name}`,
    '',
    `- **Source Workflow ID**: \`${audit.workflowId}\``,
    `- **Risk Level**: **${audit.risk.level}** (${audit.risk.score}/100)`,
    `- **Worker Compatibility**: \`${compatibility}\``,
    '',
    '## Required Pre-Cutover Steps',
    '',
    '1. Copy `.dev.vars.example` to `.dev.vars` and fill in secrets locally.',
    '2. For production, upload secrets with `wrangler secret put <NAME>`.',
    ...(kvBindings.length > 0
      ? [
          `3. Provision KV namespace(s) for Pipedream Data Store mapping: ${kvBindings.map((b) => `\`${b}\``).join(', ')} (\`wrangler kv namespace create <NAME>\`) and replace \`REPLACE_WITH_KV_NAMESPACE_ID\` in \`wrangler.toml\`.`,
        ]
      : ['3. No KV namespace bindings required unless you add state later.']),
    ...(d1Bindings.length > 0
      ? [`4. Provision D1 database (\`wrangler d1 create ${slug}-state\`) to replace \`$.service.db\`.`]
      : []),
    '5. Export any remaining Data Store / File Store records from Pipedream before **2027-04-30**.',
    '6. Port each `TODO_PORT_LOGIC` / `TODO_MANUAL_IMPLEMENTATION` block in `index.ts`.',
    ...(hasHttp ? ['7. Update webhook senders from `*.m.pipedream.net` to your deployed Workers URL.'] : []),
    '',
    '## Warnings',
    ...(warnings.length > 0 ? warnings.map((w) => `- ${w}`) : ['- None']),
    '',
  ];

  return {
    workflowId: audit.workflowId,
    slug,
    workerCode,
    wranglerToml: wranglerLines.join('\n'),
    devVarsExample: devVarsLines.join('\n'),
    migrationGuideMd: guideLines.join('\n'),
    warnings,
    compatibility,
  };
}
