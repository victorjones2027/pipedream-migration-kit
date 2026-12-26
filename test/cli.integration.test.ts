import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const EXAMPLES_DIR = path.join(ROOT, 'examples');

describe('cli integration', () => {
  it('prints help text with exit code 0', () => {
    const out = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
    assert.match(out, /pipedream-migration-kit/);
    assert.match(out, /to-n8n/);
    assert.match(out, /to-worker/);
  });

  it('runs audit in json and markdown formats', () => {
    const jsonOut = execFileSync(
      process.execPath,
      [CLI, 'audit', '--input', path.join(EXAMPLES_DIR, 'webhook-stripe-crm.json'), '--format', 'json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.totals.workflowCount, 1);
    assert.equal(parsed.totals.highestRisk, 'HIGH');

    const mdOut = execFileSync(
      process.execPath,
      [CLI, 'audit', '--input', EXAMPLES_DIR, '--format', 'markdown'],
      { encoding: 'utf8' },
    );
    assert.match(mdOut, /# Pipedream Workflows Migration Audit Report/);
    assert.match(mdOut, /## Manifest Issues/);
    assert.match(mdOut, /victorjones2027@gmail\.com/);
  });

  it('returns exit code 2 on CRITICAL risk when --fail-on-critical is set', () => {
    const res = spawnSync(
      process.execPath,
      [CLI, 'audit', '--input', path.join(EXAMPLES_DIR, 'cron-sync-pipeline.json'), '--fail-on-critical'],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 2);
  });

  it('runs full migrate command across manifest directory and emits valid artifacts', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-kit-migrate-'));
    try {
      const stdout = execFileSync(
        process.execPath,
        [CLI, 'migrate', '--input', EXAMPLES_DIR, '--out', tmpOut],
        { encoding: 'utf8' },
      );
      assert.match(stdout, /Workflows: 2/);
      assert.ok(fs.existsSync(path.join(tmpOut, 'audit-report.json')));
      assert.ok(fs.existsSync(path.join(tmpOut, 'audit-report.md')));

      const n8nFiles = fs.readdirSync(path.join(tmpOut, 'n8n'));
      assert.equal(n8nFiles.length, 2);
      for (const f of n8nFiles) {
        const wf = JSON.parse(fs.readFileSync(path.join(tmpOut, 'n8n', f), 'utf8'));
        assert.ok(Array.isArray(wf.nodes) && wf.nodes.length > 0);
        assert.equal(typeof wf.connections, 'object');
      }

      const workerDirs = fs.readdirSync(path.join(tmpOut, 'workers'));
      assert.equal(workerDirs.length, 2);
      for (const d of workerDirs) {
        assert.ok(fs.existsSync(path.join(tmpOut, 'workers', d, 'index.ts')));
        assert.ok(fs.existsSync(path.join(tmpOut, 'workers', d, 'wrangler.toml')));
        assert.ok(fs.existsSync(path.join(tmpOut, 'workers', d, '.dev.vars.example')));
        assert.ok(fs.existsSync(path.join(tmpOut, 'workers', d, 'MIGRATION.md')));
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('fails gracefully with non-zero exit code when --input or --out is missing', () => {
    const res1 = spawnSync(process.execPath, [CLI, 'audit'], { encoding: 'utf8' });
    assert.equal(res1.status, 1);
    assert.match(res1.stderr, /--input/);

    const res2 = spawnSync(
      process.execPath,
      [CLI, 'to-n8n', '--input', path.join(EXAMPLES_DIR, 'webhook-stripe-crm.json')],
      { encoding: 'utf8' },
    );
    assert.equal(res2.status, 1);
    assert.match(res2.stderr, /--out/);
  });
});
