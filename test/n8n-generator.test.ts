import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { auditWorkflow } from '../src/auditor.ts';
import { generateN8nWorkflow } from '../src/n8n-generator.ts';
import { loadExportPath, parseWorkflowObject } from '../src/parser.ts';

const EXAMPLES_DIR = path.resolve(import.meta.dirname, '..', 'examples');

describe('n8n-generator', () => {
  it('generates valid importable n8n workflow JSON with Webhook, HTTP, Code, Respond, and TODO Sticky Notes', () => {
    const loaded = loadExportPath(path.join(EXAMPLES_DIR, 'webhook-stripe-crm.json'));
    const parsed = loaded.workflows[0];
    const audit = auditWorkflow(parsed);
    const n8n = generateN8nWorkflow(parsed, audit);

    assert.equal(n8n.active, false);
    assert.equal(n8n.settings.executionOrder, 'v1');
    assert.ok(Array.isArray(n8n.nodes) && n8n.nodes.length >= 6);

    const names = new Set<string>();
    const ids = new Set<string>();
    for (const node of n8n.nodes) {
      assert.ok(!names.has(node.name), `Duplicate node name: ${node.name}`);
      assert.ok(!ids.has(node.id), `Duplicate node id: ${node.id}`);
      names.add(node.name);
      ids.add(node.id);
      assert.equal(node.position.length, 2);
      assert.equal('credentials' in node, false, 'Must NEVER fabricate credentials');
    }

    // All connection targets must exist in nodes[]
    for (const [src, spec] of Object.entries(n8n.connections)) {
      assert.ok(names.has(src), `Connection source missing node: ${src}`);
      for (const group of spec.main) {
        for (const edge of group) {
          assert.ok(names.has(edge.node), `Connection target missing node: ${edge.node}`);
          assert.equal(edge.type, 'main');
        }
      }
    }

    assert.ok(n8n.nodes.some((n) => n.type === 'n8n-nodes-base.webhook'));
    assert.ok(n8n.nodes.some((n) => n.type === 'n8n-nodes-base.httpRequest'));
    assert.ok(n8n.nodes.some((n) => n.type === 'n8n-nodes-base.code'));
    assert.ok(n8n.nodes.some((n) => n.type === 'n8n-nodes-base.respondToWebhook'));

    const stickyNotes = n8n.nodes.filter((n) => n.type === 'n8n-nodes-base.stickyNote');
    assert.ok(stickyNotes.length >= 4, 'Expected explicit TODO sticky notes + summary');
    const allNoteText = stickyNotes.map((n) => String(n.parameters.content)).join('\n');
    assert.match(allNoteText, /hubspot/i);
    assert.match(allNoteText, /slack/i);
    assert.match(allNoteText, /ds_dedupeDemo1/);
    assert.match(allNoteText, /STRIPE_WEBHOOK_SECRET/);
    assert.match(allNoteText, /2027-04-30/);
  });

  it('maps cron schedule trigger, Python code node, and disables branch steps', () => {
    const loaded = loadExportPath(path.join(EXAMPLES_DIR, 'cron-sync-pipeline.json'));
    const parsed = loaded.workflows[0];
    const audit = auditWorkflow(parsed);
    const n8n = generateN8nWorkflow(parsed, audit);

    const scheduleNode = n8n.nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger');
    assert.ok(scheduleNode);
    assert.equal(
      JSON.stringify(scheduleNode.parameters.rule).includes('0 * * * *'),
      true,
    );

    const pyNode = n8n.nodes.find(
      (n) => n.type === 'n8n-nodes-base.code' && n.parameters.language === 'python',
    );
    assert.ok(pyNode);
    assert.ok(String(pyNode.parameters.pythonCode).includes('DEFAULT_REGION'));

    const branchNode = n8n.nodes.find((n) => n.name.includes('send_high_value_email'));
    assert.ok(branchNode);
    assert.equal(branchNode.disabled, true);
    assert.equal(
      Object.values(n8n.connections)
        .flatMap((c) => c.main.flat())
        .some((edge) => edge.node === branchNode.name),
      false,
      'Branch step must remain disconnected until condition is manually restored',
    );
  });

  it('redacts accidental inline secrets inside generated Code node comments', () => {
    const fakeKey = ['ghp', '1234567890ABCDEFGHIJKLmnop'].join('_');
    const parsed = parseWorkflowObject(
      {
        schema: 'workflow.json/2026.01',
        id: 'p_redactN8n',
        name: 'Redact Check',
        triggers: [{ id: 'hi_1', type: 'http' }],
        steps: [
          {
            name: 'code_step',
            type: 'CodeCell',
            lang: 'nodejs20.x',
            code: `const tok = "${fakeKey}";`,
          },
        ],
      },
      'redact.json',
    );
    const n8n = generateN8nWorkflow(parsed, auditWorkflow(parsed));
    const serialized = JSON.stringify(n8n);
    assert.equal(serialized.includes(fakeKey), false);
    assert.match(serialized, /REDACTED_GITHUB_TOKEN/);
  });
});
