import crypto from 'node:crypto';
import { redactSecrets } from './redactor.ts';
import type {
  AuditedStep,
  AuditedTrigger,
  N8nConnectionEdge,
  N8nNode,
  N8nWorkflow,
  ParsedWorkflow,
  WorkflowAuditReport,
} from './types.ts';

function deterministicUuid(seed: string): string {
  const hex = crypto.createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function makeUniqueName(base: string, used: Set<string>): string {
  const cleaned = base.trim() || 'Step';
  if (!used.has(cleaned)) {
    used.add(cleaned);
    return cleaned;
  }
  let n = 2;
  while (used.has(`${cleaned} (${n})`)) n += 1;
  const candidate = `${cleaned} (${n})`;
  used.add(candidate);
  return candidate;
}

function slugPath(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'pipedream-webhook';
}

function buildScheduleRule(trigger: AuditedTrigger): Record<string, unknown> {
  if (trigger.cron) {
    return {
      interval: [
        {
          field: 'cronExpression',
          expression: trigger.cron,
        },
      ],
    };
  }
  if (trigger.intervalSeconds && trigger.intervalSeconds >= 3600) {
    const hours = Math.max(1, Math.round(trigger.intervalSeconds / 3600));
    return {
      interval: [
        {
          field: 'hours',
          hoursInterval: hours,
        },
      ],
    };
  }
  const minutes = trigger.intervalSeconds
    ? Math.max(1, Math.round(trigger.intervalSeconds / 60))
    : 60;
  return {
    interval: [
      {
        field: 'minutes',
        minutesInterval: minutes,
      },
    ],
  };
}

function convertPipedreamCodeToN8nCommentedCode(
  step: AuditedStep,
  rawCode: string,
): { paramKey: 'jsCode' | 'pythonCode'; value: string; todoLines: string[] } {
  const safeCode = redactSecrets(rawCode);
  const todoLines: string[] = [];

  if (step.envVars.length > 0) {
    todoLines.push(`Map env vars (${step.envVars.join(', ')}) to n8n Credentials or self-hosted $env.*`);
  }
  if (step.oauthApps.length > 0) {
    todoLines.push(`Re-authenticate OAuth app(s): ${step.oauthApps.map((o) => `${o.app} (${o.authProvisionId})`).join(', ')} — DO NOT paste plaintext tokens into Code nodes`);
  }
  if (step.dataStores.length > 0) {
    todoLines.push(`Replace Pipedream Data Store(s): ${step.dataStores.map((d) => `${d.binding}:${d.storeId}`).join(', ')} with Redis / Postgres / n8n Static Data`);
  }
  if (step.flowHelpers.length > 0) {
    todoLines.push(`Replace Pipedream flow helper(s): ${step.flowHelpers.join(', ')}`);
  }
  if (step.usesFiles) {
    todoLines.push('Replace $.files (File Store) with S3 / Cloudflare R2 / n8n Binary Data');
  }
  if (step.usesRespond) {
    todoLines.push('Replace $.respond(...) by wiring a "Respond to Webhook" node');
  }

  if (step.lang === 'python') {
    const header = [
      `# TODO(pipedream-migration): Ported skeleton from "${step.name}" (${step.runtime})`,
      ...todoLines.map((l) => `# TODO: ${l}`),
      '# Verify Python runner support (self-hosted n8n task runners) before enabling.',
      '',
    ].join('\n');
    const body = safeCode
      ? `${header}${safeCode}\n\n# n8n requires returning a list of {"json": {...}} dicts:\nreturn items\n`
      : `${header}return items\n`;
    return { paramKey: 'pythonCode', value: body, todoLines };
  }

  const header = [
    `// TODO(pipedream-migration): Ported skeleton from "${step.name}" (${step.runtime})`,
    ...todoLines.map((l) => `// TODO: ${l}`),
    '// Original Pipedream `defineComponent` exports are preserved below as reference; wire return items for n8n.',
    '',
  ].join('\n');

  const body = safeCode
    ? [
        header,
        'const items = $input.all();',
        '// Reference Pipedream step source (adapt steps.* -> $("NodeName").first().json):',
        '/*',
        safeCode.replace(/\*\//g, '* /'),
        '*/',
        'return items.map((item) => ({',
        '  json: {',
        '    ...item.json,',
        `    _migrationTodo: "Complete porting step '${step.name}'",`,
        '  },',
        '}));',
      ].join('\n')
    : [
        header,
        'const items = $input.all();',
        `return items.map((item) => ({ json: { ...item.json, _migrationTodo: "Missing inline code for '${step.name}'" } }));`,
      ].join('\n');

  return { paramKey: 'jsCode', value: body, todoLines };
}

function addConnection(
  connections: N8nWorkflow['connections'],
  fromName: string,
  toName: string,
): void {
  if (!connections[fromName]) {
    connections[fromName] = { main: [[]] };
  }
  const edge: N8nConnectionEdge = { node: toName, type: 'main', index: 0 };
  connections[fromName].main[0].push(edge);
}

export function generateN8nWorkflow(
  parsed: ParsedWorkflow,
  audit: WorkflowAuditReport,
): N8nWorkflow {
  const nodes: N8nNode[] = [];
  const connections: N8nWorkflow['connections'] = {};
  const usedNames = new Set<string>();
  const migrationNotes: string[] = [
    'Generated by pipedream-migration-kit. Credentials are NEVER fabricated or embedded.',
    'Review every yellow TODO Sticky Note before activating this workflow.',
  ];

  const triggerNodeNames: string[] = [];
  const START_X = 240;
  const BASE_Y = 360;
  const COL_GAP = 280;
  const ROW_GAP = 200;

  const triggersToBuild = audit.triggers.length > 0 ? audit.triggers : [];

  triggersToBuild.forEach((tr, idx) => {
    const y = BASE_Y + idx * ROW_GAP;
    if (tr.kind === 'http') {
      const name = makeUniqueName(`Webhook (${tr.id})`, usedNames);
      triggerNodeNames.push(name);
      nodes.push({
        parameters: {
          httpMethod: tr.method || 'POST',
          path: `${slugPath(audit.name)}-${slugPath(tr.id)}`,
          responseMode: tr.customResponse ? 'responseNode' : 'onReceived',
          options: {},
        },
        id: deterministicUuid(`${audit.workflowId}:trigger:${tr.id}:${idx}`),
        name,
        type: 'n8n-nodes-base.webhook',
        typeVersion: 2,
        position: [START_X, y],
        webhookId: deterministicUuid(`${audit.workflowId}:webhook:${tr.id}`),
        ...(tr.disabled ? { disabled: true } : {}),
      });
    } else if (tr.kind === 'timer') {
      const name = makeUniqueName(`Schedule (${tr.id})`, usedNames);
      triggerNodeNames.push(name);
      nodes.push({
        parameters: {
          rule: buildScheduleRule(tr),
        },
        id: deterministicUuid(`${audit.workflowId}:trigger:${tr.id}:${idx}`),
        name,
        type: 'n8n-nodes-base.scheduleTrigger',
        typeVersion: 1.2,
        position: [START_X, y],
        ...(tr.disabled ? { disabled: true } : {}),
      });
    } else {
      const name = makeUniqueName(`TODO Trigger (${tr.id})`, usedNames);
      triggerNodeNames.push(name);
      nodes.push({
        parameters: {},
        id: deterministicUuid(`${audit.workflowId}:trigger:${tr.id}:${idx}`),
        name,
        type: 'n8n-nodes-base.manualTrigger',
        typeVersion: 1,
        position: [START_X, y],
        disabled: true,
      });
      const noteName = makeUniqueName(`TODO Note: Trigger ${tr.id}`, usedNames);
      nodes.push({
        parameters: {
          content: [
            `## TODO: Replace Trigger "${tr.id}" (${tr.kind})`,
            `- Source app: ${tr.sourceApp || 'n/a'}`,
            `- Recommended target: ${tr.migrationTarget}`,
            ...tr.authProvisionIds.map((apn) => `- Re-authenticate OAuth account: \`${apn}\` (never exported by Pipedream)`),
            ...tr.notes.map((n) => `- ${n}`),
          ].join('\n'),
          width: 320,
          height: 220,
          color: 3,
        },
        id: deterministicUuid(`${audit.workflowId}:note:trigger:${tr.id}:${idx}`),
        name: noteName,
        type: 'n8n-nodes-base.stickyNote',
        typeVersion: 1,
        position: [START_X - 20, y - 260],
      });
      migrationNotes.push(`Trigger "${tr.id}" (${tr.kind}) converted to disabled Manual Trigger + TODO note.`);
    }
  });

  if (triggerNodeNames.length === 0) {
    const name = makeUniqueName('Manual Trigger (Review)', usedNames);
    triggerNodeNames.push(name);
    nodes.push({
      parameters: {},
      id: deterministicUuid(`${audit.workflowId}:trigger:fallback`),
      name,
      type: 'n8n-nodes-base.manualTrigger',
      typeVersion: 1,
      position: [START_X, BASE_Y],
    });
    migrationNotes.push('No triggers found in export; added Manual Trigger placeholder.');
  }

  let prevSequentialNode: string | null = null;
  let colIndex = 1;

  audit.steps.forEach((step, idx) => {
    const rawStep = parsed.steps[idx];
    const x = START_X + colIndex * COL_GAP;
    const isBranch = step.inBranch !== null;
    const y = isBranch ? BASE_Y + 260 : BASE_Y;
    colIndex += 1;

    const noteBullets: string[] = [];
    let createdNodeName = '';

    if (step.kind === 'http_action' && step.httpSpec) {
      createdNodeName = makeUniqueName(step.name, usedNames);
      const headerEntries = Object.entries(step.httpSpec.headers).map(([name, value]) => ({
        name,
        value,
      }));
      nodes.push({
        parameters: {
          method: step.httpSpec.method,
          url: redactSecrets(step.httpSpec.url),
          sendHeaders: headerEntries.length > 0,
          ...(headerEntries.length > 0 ? { headerParameters: { parameters: headerEntries } } : {}),
          options: {},
        },
        id: deterministicUuid(`${audit.workflowId}:step:${idx}:${step.name}`),
        name: createdNodeName,
        type: 'n8n-nodes-base.httpRequest',
        typeVersion: 4.2,
        position: [x, y],
        ...(step.disabled || isBranch ? { disabled: true } : {}),
      });
      if (step.httpSpec.hasAuthHeader) {
        noteBullets.push('Re-bind auth header via n8n Credentials (redacted, not copied).');
      }
      if (step.httpSpec.bodyHint) {
        noteBullets.push(`Restore request body: ${step.httpSpec.bodyHint}`);
      }
    } else if (step.kind === 'code') {
      createdNodeName = makeUniqueName(step.name, usedNames);
      const converted = convertPipedreamCodeToN8nCommentedCode(step, rawStep?.code ?? '');
      noteBullets.push(...converted.todoLines);
      nodes.push({
        parameters: {
          mode: 'runOnceForAllItems',
          ...(converted.paramKey === 'pythonCode' ? { language: 'python' } : {}),
          [converted.paramKey]: converted.value,
        },
        id: deterministicUuid(`${audit.workflowId}:step:${idx}:${step.name}`),
        name: createdNodeName,
        type: 'n8n-nodes-base.code',
        typeVersion: 2,
        position: [x, y],
        ...(step.disabled || isBranch ? { disabled: true } : {}),
      });
    } else {
      createdNodeName = makeUniqueName(`TODO ${step.name}`, usedNames);
      nodes.push({
        parameters: {},
        id: deterministicUuid(`${audit.workflowId}:step:${idx}:${step.name}`),
        name: createdNodeName,
        type: 'n8n-nodes-base.noOp',
        typeVersion: 1,
        position: [x, y],
        disabled: true,
      });
      noteBullets.push(`Replace Pipedream ${step.kind}: \`${step.componentKey || step.name}\``);
      if (step.oauthApps.length > 0) {
        noteBullets.push(`OAuth credentials missing: ${step.oauthApps.map((o) => `${o.app} (${o.authProvisionId})`).join(', ')}`);
      }
      if (step.dataStores.length > 0) {
        noteBullets.push(`Data Store excluded from export: ${step.dataStores.map((d) => `${d.binding}:${d.storeId}`).join(', ')}`);
      }
      if (step.usesFiles) {
        noteBullets.push('File Store ($.files) excluded from export; migrate to R2/S3.');
      }
    }

    if (isBranch) {
      noteBullets.push(`Inside Pipedream deployment branch "${step.inBranch}". Disabled until branch IF/Switch condition is re-wired.`);
    }
    if (step.redactedSecretsFound.length > 0) {
      noteBullets.push(`Redacted placeholders present: ${step.redactedSecretsFound.join('; ')}`);
    }

    if (noteBullets.length > 0) {
      const noteName = makeUniqueName(`TODO: ${step.name}`, usedNames);
      nodes.push({
        parameters: {
          content: [
            `### TODO — Step "${step.name}"`,
            ...noteBullets.map((b) => `- ${b}`),
          ].join('\n'),
          width: 260,
          height: Math.min(340, 90 + noteBullets.length * 42),
          color: step.oauthApps.length > 0 || step.dataStores.length > 0 ? 1 : 4,
        },
        id: deterministicUuid(`${audit.workflowId}:note:step:${idx}:${step.name}`),
        name: noteName,
        type: 'n8n-nodes-base.stickyNote',
        typeVersion: 1,
        position: [x - 10, isBranch ? y + 140 : y - 260],
      });
    }

    if (!isBranch) {
      if (prevSequentialNode === null) {
        for (const tn of triggerNodeNames) {
          addConnection(connections, tn, createdNodeName);
        }
      } else {
        addConnection(connections, prevSequentialNode, createdNodeName);
      }
      prevSequentialNode = createdNodeName;
    }
  });

  // Wire Respond to Webhook node when custom response is enabled
  const hasHttpTrigger = audit.triggers.some((t) => t.kind === 'http');
  if (hasHttpTrigger && audit.summary.usesRespond && prevSequentialNode) {
    const respondName = makeUniqueName('Respond to Webhook', usedNames);
    nodes.push({
      parameters: {
        respondWith: 'json',
        responseBody: '={{ $json }}',
        options: {},
      },
      id: deterministicUuid(`${audit.workflowId}:respond`),
      name: respondName,
      type: 'n8n-nodes-base.respondToWebhook',
      typeVersion: 1.1,
      position: [START_X + colIndex * COL_GAP, BASE_Y],
    });
    addConnection(connections, prevSequentialNode, respondName);
  }

  // Always place a summary Sticky Note on the canvas
  const summaryName = makeUniqueName('Migration Summary', usedNames);
  nodes.push({
    parameters: {
      content: [
        `# Pipedream Migration Skeleton: ${audit.name}`,
        `- Source ID: \`${audit.workflowId}\` (schema: \`${audit.schema}\`)`,
        `- Risk: **${audit.risk.level} (${audit.risk.score}/100)**`,
        `- Missing Env Vars: ${audit.summary.envVars.length > 0 ? audit.summary.envVars.join(', ') : 'none'}`,
        `- OAuth Apps to Re-auth: ${audit.summary.oauthApps.length > 0 ? audit.summary.oauthApps.map((o) => o.app).join(', ') : 'none'}`,
        `- Data Stores to Dump: ${audit.summary.dataStores.length > 0 ? audit.summary.dataStores.map((d) => d.storeId).join(', ') : 'none'}`,
        '- Reminder: Pipedream export tool & data deletion deadline is **2027-04-30**.',
        '- No credentials were fabricated in this JSON.',
      ].join('\n'),
      width: 440,
      height: 280,
      color: 6,
    },
    id: deterministicUuid(`${audit.workflowId}:summary-note`),
    name: summaryName,
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position: [START_X, BASE_Y - 560],
  });

  return {
    name: `${audit.name} (Migrated from Pipedream)`,
    nodes,
    connections,
    pinData: {},
    active: false,
    settings: {
      executionOrder: 'v1',
    },
    meta: {
      generatedBy: 'pipedream-migration-kit',
      sourceWorkflowId: audit.workflowId,
      sourceSchema: audit.schema,
      migrationNotes,
    },
  };
}
