import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { auditExport, auditWorkflow } from '../src/auditor.ts';
import { loadExportPath, parseWorkflowObject } from '../src/parser.ts';
import { redactSecrets } from '../src/redactor.ts';
import { renderMarkdownReport } from '../src/reporter.ts';

const EXAMPLES_DIR = path.resolve(import.meta.dirname, '..', 'examples');

describe('auditor & parser', () => {
  it('audits webhook-stripe-crm.json with all triggers, steps, env, OAuth, Data Store, $.flow, and webhooks', () => {
    const loaded = loadExportPath(path.join(EXAMPLES_DIR, 'webhook-stripe-crm.json'));
    const report = auditExport(loaded);

    assert.equal(report.totals.workflowCount, 1);
    const wf = report.workflows[0];
    assert.equal(wf.workflowId, 'p_stripeCrm01');
    assert.equal(wf.triggers.length, 1);
    assert.equal(wf.triggers[0].kind, 'http');
    assert.equal(wf.triggers[0].customResponse, true);

    assert.equal(wf.summary.stepCount, 4);
    assert.equal(wf.summary.nodeStepCount, 1);
    assert.equal(wf.summary.httpActionCount, 1);
    assert.equal(wf.summary.appActionCount, 2);
    assert.deepEqual(wf.summary.envVars, ['STRIPE_WEBHOOK_SECRET']);
    assert.deepEqual(wf.summary.oauthApps.map((o) => o.app).sort(), ['hubspot', 'slack']);
    assert.equal(wf.summary.dataStores[0].storeId, 'ds_dedupeDemo1');
    assert.deepEqual(wf.summary.flowHelpers, ['$.flow.exit']);
    assert.equal(wf.summary.usesRespond, true);
    assert.equal(wf.summary.redactedSecretCount, 1);
    assert.ok(wf.summary.externalWebhooks.includes('https://hooks.billing-internal.test/audit'));
    assert.ok(wf.summary.externalWebhooks.includes('https://api.acme-ops.test/v1/invoice-alert'));
    assert.equal(wf.risk.level, 'HIGH');
    assert.equal(wf.risk.score, 64);
  });

  it('audits unpacked manifest directory and flags skipped workflows & deployment branches', () => {
    const loaded = loadExportPath(EXAMPLES_DIR);
    const report = auditExport(loaded);

    assert.equal(report.totals.workflowCount, 2);
    assert.equal(report.totals.skippedInManifest, 1);
    assert.ok(report.manifestIssues.some((m) => m.includes('skipped_never_deployed')));
    assert.ok(report.manifestIssues.some((m) => m.includes('OAuth credentials')));

    const cronWf = report.workflows.find((w) => w.workflowId === 'p_cronSync02');
    assert.ok(cronWf, 'expected cron workflow to be loaded');
    assert.equal(cronWf.triggers[0].kind, 'timer');
    assert.equal(cronWf.triggers[0].cron, '0 * * * *');
    assert.equal(cronWf.summary.pythonStepCount, 1);
    assert.equal(cronWf.summary.usesFiles, true);
    assert.equal(cronWf.summary.branchStepCount, 1);
    assert.deepEqual(cronWf.summary.envVars, ['DEFAULT_REGION', 'SHOPIFY_ORDERS_URL']);
    assert.equal(cronWf.steps[2].inBranch, 'branch_high_value');
  });

  it('detects sibling ./step/entry.js files referenced by classic workflow/2022.04 exports', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-kit-sibling-'));
    try {
      const stepDir = path.join(tmp, 'notify');
      fs.mkdirSync(stepDir, { recursive: true });
      fs.writeFileSync(
        path.join(stepDir, 'entry.js'),
        'export default defineComponent({ async run() { const k = process.env.WEBHOOK_SIGNING_KEY; await this.store.set("x", k); } });',
        'utf8',
      );
      const wfPath = path.join(tmp, 'wf.json');
      fs.writeFileSync(
        wfPath,
        JSON.stringify({
          schema: 'workflow/2022.04',
          name: 'Sibling Code Workflow',
          triggers: [{ id: 'hi_12345' }],
          steps: [{ namespace: 'notify', runtime: 'nodejs20.x', uses: './notify/entry.js', props: { store: { storeId: 'ds_abc' } } }],
        }),
        'utf8',
      );

      const loaded = loadExportPath(wfPath);
      const wf = auditWorkflow(loaded.workflows[0]);
      assert.equal(wf.triggers[0].kind, 'http');
      assert.deepEqual(wf.summary.envVars, ['WEBHOOK_SIGNING_KEY']);
      assert.equal(wf.summary.dataStores[0].storeId, 'ds_abc');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('masks potential hardcoded secrets without ever leaking plaintext values', () => {
    const fakeToken = ['sk', 'live', 'ABCDEFGH1234567890123456'].join('_');
    const raw = parseWorkflowObject(
      {
        schema: 'workflow.json/2026.01',
        id: 'p_leakTest',
        name: 'Leak Guard Test',
        triggers: [{ id: 'hi_99', type: 'http' }],
        steps: [
          {
            name: 'bad_step',
            type: 'CodeCell',
            lang: 'nodejs20.x',
            code: `const t = "${fakeToken}";`,
            props: {
              apiKey: 'super-secret-value-123456789',
            },
          },
        ],
      },
      'leak.json',
    );

    const wf = auditWorkflow(raw);
    assert.equal(wf.risk.level, 'CRITICAL');
    assert.ok(wf.risk.findings.some((f) => f.code === 'HARDCODED_SECRET_RISK'));
    assert.ok(wf.summary.potentialHardcodedSecrets.length >= 2);

    const md = renderMarkdownReport({
      generatedAt: '2026-12-26T00:00:00Z',
      toolVersion: '1.0.0',
      inputPath: 'leak.json',
      manifest: null,
      manifestIssues: [],
      workflows: [wf],
      totals: {
        workflowCount: 1,
        highestRisk: 'CRITICAL',
        uniqueEnvVars: [],
        uniqueOAuthApps: [],
        uniqueDataStores: [],
        totalExternalWebhooks: 0,
        skippedInManifest: 0,
      },
    });
    assert.equal(md.includes(fakeToken), false);
    assert.equal(md.includes('super-secret-value-123456789'), false);
    assert.equal(redactSecrets(`Bearer ${'A'.repeat(24)}`), 'Bearer [REDACTED]');
  });

  it('scores simple stateless HTTP workflow as LOW risk and suggests Starter tier', () => {
    const raw = parseWorkflowObject(
      {
        schema: 'workflow.json/2026.01',
        id: 'p_simple',
        name: 'Simple Relay',
        triggers: [{ id: 'hi_1', type: 'http', props: { http_method: 'POST' } }],
        steps: [
          {
            name: 'relay',
            type: 'action',
            uses: 'http-send_http_request@1.0.0',
            props: { httpRequest: { method: 'POST', url: 'https://relay.acme.test/hook' } },
          },
        ],
      },
      'simple.json',
    );

    const wf = auditWorkflow(raw);
    assert.equal(wf.risk.level, 'LOW');
    assert.equal(wf.risk.suggestedTier.priceRangeUsd, '$150-$190');
  });

  it('rejects YAML files cleanly with guidance toward JSON export', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-kit-yaml-'));
    try {
      const yamlPath = path.join(tmp, 'workflow.yaml');
      fs.writeFileSync(yamlPath, 'schema: workflow/2022.04\n', 'utf8');
      assert.throws(() => loadExportPath(yamlPath), /Export JSON from https:\/\/connect\.pipedream\.com/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
