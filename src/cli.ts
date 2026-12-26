#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { auditExport } from './auditor.ts';
import { generateN8nWorkflow } from './n8n-generator.ts';
import { loadExportPath } from './parser.ts';
import { renderMarkdownReport, renderTextSummary } from './reporter.ts';
import { generateWorkerSkeleton } from './worker-generator.ts';

interface CliArgs {
  command: string;
  input?: string;
  out?: string;
  format: 'text' | 'markdown' | 'json';
  failOnCritical: boolean;
}

const HELP_TEXT = `pipedream-migration-kit (Node 22, zero dependencies)

Usage:
  node src/cli.ts <command> --input <path> [options]

Commands:
  audit       Audit a Pipedream workflow JSON file or unpacked export directory
  to-n8n      Generate n8n workflow JSON skeleton(s) with explicit TODO Sticky Notes
  to-worker   Generate Cloudflare Workers TypeScript skeleton(s) + wrangler.toml
  migrate     Run audit + generate both n8n JSON and Cloudflare Worker skeleton(s)

Options:
  --input <path>        Path to workflow .json file or unpacked project export directory
  --out <dir>           Output directory (required for to-n8n, to-worker, migrate)
  --format <fmt>        audit output format: text | markdown | json (default: text)
  --fail-on-critical    Exit with code 2 if any workflow has CRITICAL risk
  -h, --help            Show this help message
`;

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    command: '',
    format: 'text',
    failOnCritical: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      args.command = 'help';
      return args;
    }
    if (!token.startsWith('-') && !args.command) {
      args.command = token;
      continue;
    }
    if (token === '--input' || token === '-i') {
      args.input = argv[++i];
      continue;
    }
    if (token === '--out' || token === '-o') {
      args.out = argv[++i];
      continue;
    }
    if (token === '--format' || token === '-f') {
      const fmt = (argv[++i] ?? '').toLowerCase();
      if (fmt === 'text' || fmt === 'markdown' || fmt === 'json') {
        args.format = fmt;
      } else {
        throw new Error(`Invalid --format "${fmt}". Choose text, markdown, or json.`);
      }
      continue;
    }
    if (token === '--fail-on-critical') {
      args.failOnCritical = true;
      continue;
    }
    throw new Error(`Unknown argument: "${token}". Use --help for usage.`);
  }

  return args;
}

function safeFileSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'workflow';
}

function writeFileEnsureDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function runCli(argv: string[]): number {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (!args.command || args.command === 'help') {
    console.log(HELP_TEXT);
    return 0;
  }

  if (!['audit', 'to-n8n', 'to-worker', 'migrate'].includes(args.command)) {
    console.error(`Unknown command "${args.command}". Use --help for valid commands.`);
    return 1;
  }

  if (!args.input) {
    console.error('Missing required flag: --input <path>');
    return 1;
  }

  if (args.command !== 'audit' && !args.out) {
    console.error(`Missing required flag for "${args.command}": --out <dir>`);
    return 1;
  }

  const loaded = loadExportPath(args.input);
  const report = auditExport(loaded);

  if (args.command === 'audit') {
    const rendered =
      args.format === 'json'
        ? JSON.stringify(report, null, 2)
        : args.format === 'markdown'
          ? renderMarkdownReport(report)
          : renderTextSummary(report);

    if (args.out) {
      const ext = args.format === 'json' ? 'json' : args.format === 'markdown' ? 'md' : 'txt';
      const outFile = path.resolve(args.out, `audit-report.${ext}`);
      writeFileEnsureDir(outFile, rendered);
      console.log(`Audit report written to ${outFile}`);
    } else {
      console.log(rendered);
    }
    return args.failOnCritical && report.totals.highestRisk === 'CRITICAL' ? 2 : 0;
  }

  const outDir = path.resolve(args.out!);
  fs.mkdirSync(outDir, { recursive: true });

  if (args.command === 'migrate') {
    writeFileEnsureDir(path.join(outDir, 'audit-report.json'), JSON.stringify(report, null, 2));
    writeFileEnsureDir(path.join(outDir, 'audit-report.md'), renderMarkdownReport(report));
  }

  for (let i = 0; i < loaded.workflows.length; i += 1) {
    const parsed = loaded.workflows[i];
    const wfAudit = report.workflows[i];
    const slug = `${safeFileSlug(wfAudit.name)}-${safeFileSlug(wfAudit.workflowId)}`;

    if (args.command === 'to-n8n' || args.command === 'migrate') {
      const n8nJson = generateN8nWorkflow(parsed, wfAudit);
      writeFileEnsureDir(
        path.join(outDir, 'n8n', `${slug}.n8n.json`),
        JSON.stringify(n8nJson, null, 2),
      );
    }

    if (args.command === 'to-worker' || args.command === 'migrate') {
      const worker = generateWorkerSkeleton(parsed, wfAudit);
      const wDir = path.join(outDir, 'workers', slug);
      writeFileEnsureDir(path.join(wDir, 'index.ts'), worker.workerCode);
      writeFileEnsureDir(path.join(wDir, 'wrangler.toml'), worker.wranglerToml);
      writeFileEnsureDir(path.join(wDir, '.dev.vars.example'), worker.devVarsExample);
      writeFileEnsureDir(path.join(wDir, 'MIGRATION.md'), worker.migrationGuideMd);
    }
  }

  console.log(renderTextSummary(report));
  console.log(`Generated artifacts in ${outDir}`);
  return args.failOnCritical && report.totals.highestRisk === 'CRITICAL' ? 2 : 0;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('cli.ts')) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
