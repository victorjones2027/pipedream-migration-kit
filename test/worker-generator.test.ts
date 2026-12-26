import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { auditWorkflow } from '../src/auditor.ts';
import { loadExportPath, parseWorkflowObject } from '../src/parser.ts';
import { generateWorkerSkeleton } from '../src/worker-generator.ts';

const EXAMPLES_DIR = path.resolve(import.meta.dirname, '..', 'examples');

describe('worker-generator', () => {
  it('generates syntactically valid Cloudflare Worker TS + wrangler.toml with KV/D1/env guidance', () => {
    const loaded = loadExportPath(path.join(EXAMPLES_DIR, 'webhook-stripe-crm.json'));
    const parsed = loaded.workflows[0];
    const audit = auditWorkflow(parsed);
    const worker = generateWorkerSkeleton(parsed, audit);

    assert.equal(worker.compatibility, 'PARTIAL_MANUAL_STEPS');
    assert.match(worker.workerCode, /async fetch\(request: Request, env: Env\): Promise<Response>/);
    assert.match(worker.workerCode, /STRIPE_WEBHOOK_SECRET: string;/);
    assert.match(worker.workerCode, /DEDUPESTORE: KVNamespaceLike;/);
    assert.match(worker.wranglerToml, /\[\[kv_namespaces\]\]/);
    assert.match(worker.wranglerToml, /binding = "DEDUPESTORE"/);
    assert.match(worker.wranglerToml, /# wrangler secret put STRIPE_WEBHOOK_SECRET/);
    assert.match(worker.devVarsExample, /STRIPE_WEBHOOK_SECRET=REPLACE_ME/);
    assert.match(worker.migrationGuideMd, /2027-04-30/);

    // Verify generated index.ts parses and loads cleanly under Node 22 native TypeScript execution
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-kit-worker-'));
    try {
      const workerFile = path.join(tmp, 'index.ts');
      fs.writeFileSync(workerFile, worker.workerCode, 'utf8');
      const out = execFileSync(
        process.execPath,
        [
          '-e',
          `import(${JSON.stringify('file://' + workerFile.replace(/\\/g, '/'))}).then((m) => console.log(typeof m.default.fetch))`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(out.trim(), 'function');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('generates scheduled() cron handler and flags Python workflow as NOT_RECOMMENDED_AS_SINGLE_WORKER', () => {
    const loaded = loadExportPath(path.join(EXAMPLES_DIR, 'cron-sync-pipeline.json'));
    const parsed = loaded.workflows[0];
    const audit = auditWorkflow(parsed);
    const worker = generateWorkerSkeleton(parsed, audit);

    assert.equal(worker.compatibility, 'NOT_RECOMMENDED_AS_SINGLE_WORKER');
    assert.match(worker.workerCode, /async scheduled\(/);
    assert.match(worker.wranglerToml, /\[triggers\]/);
    assert.match(worker.wranglerToml, /crons = \["0 \* \* \* \*"\]/);
    assert.match(worker.migrationGuideMd, /R2 bucket/i);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-kit-worker-cron-'));
    try {
      const workerFile = path.join(tmp, 'index.ts');
      fs.writeFileSync(workerFile, worker.workerCode, 'utf8');
      const out = execFileSync(
        process.execPath,
        [
          '-e',
          `import(${JSON.stringify('file://' + workerFile.replace(/\\/g, '/'))}).then((m) => console.log(typeof m.default.scheduled))`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(out.trim(), 'function');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adds D1 database binding guidance when legacy $.service.db is detected', () => {
    const parsed = parseWorkflowObject(
      {
        schema: 'workflow.json/2026.01',
        id: 'p_legacyDb',
        name: 'Legacy DB Job',
        triggers: [{ id: 'ti_1', type: 'timer', props: { cron: '*/15 * * * *' } }],
        steps: [
          {
            name: 'read_db',
            type: 'CodeCell',
            lang: 'nodejs20.x',
            code: 'export default defineComponent({ async run() { return await this.db.get("k") || $.service.db; } });',
          },
        ],
      },
      'legacy.json',
    );
    const worker = generateWorkerSkeleton(parsed, auditWorkflow(parsed));
    assert.match(worker.wranglerToml, /\[\[d1_databases\]\]/);
    assert.match(worker.workerCode, /STATE_DB: D1DatabaseLike;/);
    assert.match(worker.migrationGuideMd, /wrangler d1 create/);
  });

  it('generated Worker /health endpoint executes cleanly under Node 22', async () => {
    const parsed = parseWorkflowObject(
      {
        schema: 'workflow.json/2026.01',
        id: 'p_smokeWorker',
        name: 'Smoke HTTP',
        triggers: [{ id: 'hi_1', type: 'http' }],
        steps: [
          {
            name: 'echo',
            type: 'CodeCell',
            lang: 'nodejs20.x',
            code: 'export default defineComponent({ async run() { return { ok: true }; } });',
          },
        ],
      },
      'smoke.json',
    );
    const worker = generateWorkerSkeleton(parsed, auditWorkflow(parsed));
    assert.equal(worker.compatibility, 'READY_WITH_ENV_FILL');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-kit-worker-run-'));
    try {
      const workerFile = path.join(tmp, 'index.ts');
      fs.writeFileSync(workerFile, worker.workerCode, 'utf8');
      const out = execFileSync(
        process.execPath,
        [
          '-e',
          `import(${JSON.stringify('file://' + workerFile.replace(/\\/g, '/'))}).then(async (m) => { const r = await m.default.fetch(new Request('https://worker.local/health'), {}); console.log(await r.text()); })`,
        ],
        { encoding: 'utf8' },
      );
      const json = JSON.parse(out.trim());
      assert.equal(json.ok, true);
      assert.equal(json.workflow, 'p_smokeWorker');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
