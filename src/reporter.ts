import type { ProjectAuditReport, WorkflowAuditReport } from './types.ts';

function renderWorkflowMarkdown(wf: WorkflowAuditReport): string {
  const lines: string[] = [
    `## Workflow: ${wf.name} (\`${wf.workflowId}\`)`,
    '',
    `- **Schema**: \`${wf.schema}\``,
    `- **Risk Level**: **${wf.risk.level}** (Score: ${wf.risk.score}/100)`,
    `- **Suggested Fixed-Price Package**: **${wf.risk.suggestedTier.name}** (${wf.risk.suggestedTier.priceRangeUsd}) — ${wf.risk.suggestedTier.rationale}`,
    `- **Counts**: ${wf.summary.triggerCount} trigger(s), ${wf.summary.stepCount} step(s) (${wf.summary.nodeStepCount} Node, ${wf.summary.pythonStepCount} Python, ${wf.summary.httpActionCount} HTTP action, ${wf.summary.appActionCount} app action, ${wf.summary.branchStepCount} branch step)`,
    '',
  ];

  if (wf.triggers.length > 0) {
    lines.push('### Triggers');
    lines.push('');
    lines.push('| ID | Type | Schedule / Method | OAuth Re-auth | Target Mapping |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const t of wf.triggers) {
      const detail = t.kind === 'http'
        ? `${t.method || 'POST'}${t.customResponse ? ' (custom response)' : ''}`
        : t.kind === 'timer'
          ? (t.cron || (t.intervalSeconds ? `every ${t.intervalSeconds}s` : 'unspecified'))
          : (t.sourceApp || '-');
      lines.push(`| \`${t.id}\` | \`${t.kind}\` | ${detail} | ${t.authProvisionIds.join(', ') || 'none'} | ${t.migrationTarget} |`);
    }
    lines.push('');
  }

  lines.push('### Steps');
  lines.push('');
  lines.push('| # | Name | Kind | Runtime | Component / Branch | Gaps |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const s of wf.steps) {
    const gaps: string[] = [];
    if (s.envVars.length > 0) gaps.push(`env:${s.envVars.length}`);
    if (s.oauthApps.length > 0) gaps.push(`oauth:${s.oauthApps.map((o) => o.app).join('/')}`);
    if (s.dataStores.length > 0) gaps.push(`store:${s.dataStores.map((d) => d.storeId).join('/')}`);
    if (s.flowHelpers.length > 0) gaps.push(s.flowHelpers.join('/'));
    if (s.usesRespond) gaps.push('$.respond');
    if (s.usesFiles) gaps.push('$.files');
    if (s.usesServiceDb) gaps.push('$.service.db');
    const comp = [s.componentKey || '-', s.inBranch ? `branch:${s.inBranch}` : ''].filter(Boolean).join(' ');
    lines.push(`| ${s.index + 1} | \`${s.name}\` | \`${s.kind}\` | \`${s.runtime}\` | ${comp} | ${gaps.join(', ') || 'none'} |`);
  }
  lines.push('');

  lines.push('### Missing Dependencies (Excluded from Pipedream Export JSON)');
  lines.push('');
  lines.push(`- **Environment Variables**: ${wf.summary.envVars.length > 0 ? wf.summary.envVars.map((v) => `\`${v}\``).join(', ') : 'none'}`);
  lines.push(`- **OAuth / Connected Accounts**: ${wf.summary.oauthApps.length > 0 ? wf.summary.oauthApps.map((o) => `\`${o.app}\` (${o.authProvisionId})`).join(', ') : 'none'}`);
  lines.push(`- **Data Stores**: ${wf.summary.dataStores.length > 0 ? wf.summary.dataStores.map((d) => `\`${d.binding}\` (${d.storeId})`).join(', ') : 'none'}`);
  lines.push(`- **External Webhooks / URLs**: ${wf.summary.externalWebhooks.length > 0 ? wf.summary.externalWebhooks.map((u) => `\`${u}\``).join(', ') : 'none'}`);
  lines.push(`- **Redacted Placeholders**: ${wf.summary.redactedSecretCount}`);
  if (wf.summary.potentialHardcodedSecrets.length > 0) {
    lines.push(`- **Potential Hardcoded Secrets (values masked)**: ${wf.summary.potentialHardcodedSecrets.map((x) => `\`${x}\``).join(', ')}`);
  }
  lines.push('');

  if (wf.risk.findings.length > 0) {
    lines.push('### Risk Findings');
    lines.push('');
    for (const f of wf.risk.findings) {
      lines.push(`- **[${f.severity}] \`${f.code}\`**: ${f.message} _Fix:_ ${f.recommendation}`);
    }
    lines.push('');
  }

  if (wf.warnings.length > 0) {
    lines.push('### Parser Warnings');
    lines.push('');
    for (const w of wf.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function renderMarkdownReport(report: ProjectAuditReport): string {
  const lines: string[] = [
    '# Pipedream Workflows Migration Audit Report',
    '',
    `- **Generated**: ${report.generatedAt}`,
    `- **Tool**: pipedream-migration-kit v${report.toolVersion}`,
    `- **Workflows Audited**: ${report.totals.workflowCount}`,
    `- **Highest Risk**: **${report.totals.highestRisk}**`,
    `- **Unique Missing Env Vars**: ${report.totals.uniqueEnvVars.length}`,
    `- **Unique OAuth Apps**: ${report.totals.uniqueOAuthApps.join(', ') || 'none'}`,
    `- **Unique Data Stores**: ${report.totals.uniqueDataStores.length}`,
    `- **External Webhook/API URLs**: ${report.totals.totalExternalWebhooks}`,
    `- **Pipedream Export Deadline**: **2027-04-30** (all remaining credentials, Data Stores & File Store deleted afterward)`,
    '',
  ];

  if (report.manifestIssues.length > 0) {
    lines.push('## Manifest Issues');
    lines.push('');
    for (const issue of report.manifestIssues) {
      lines.push(`- ${issue}`);
    }
    lines.push('');
  }

  for (const wf of report.workflows) {
    lines.push(renderWorkflowMarkdown(wf));
  }

  lines.push('---');
  lines.push('Need this migrated cleanly to n8n or Cloudflare Workers? Fixed-price async packages ($150–$400, zero meetings): `victorjones2027@gmail.com`.');
  lines.push('');
  return lines.join('\n');
}

export function renderTextSummary(report: ProjectAuditReport): string {
  const lines: string[] = [
    `Pipedream Migration Audit (v${report.toolVersion})`,
    `Workflows: ${report.totals.workflowCount} | Highest Risk: ${report.totals.highestRisk} | Skipped in manifest: ${report.totals.skippedInManifest}`,
    `Unique Env Vars: ${report.totals.uniqueEnvVars.length} | OAuth Apps: ${report.totals.uniqueOAuthApps.length} | Data Stores: ${report.totals.uniqueDataStores.length} | External URLs: ${report.totals.totalExternalWebhooks}`,
  ];
  if (report.manifestIssues.length > 0) {
    lines.push(`Manifest Issues (${report.manifestIssues.length}):`);
    for (const issue of report.manifestIssues) {
      lines.push(`  ! ${issue}`);
    }
  }
  for (const wf of report.workflows) {
    lines.push(
      `- ${wf.name} [${wf.workflowId}] -> ${wf.risk.level} (${wf.risk.score}/100) | ${wf.summary.triggerCount} triggers, ${wf.summary.stepCount} steps | Est: ${wf.risk.suggestedTier.priceRangeUsd}`,
    );
  }
  return lines.join('\n');
}
