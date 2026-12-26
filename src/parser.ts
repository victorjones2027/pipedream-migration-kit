import fs from 'node:fs';
import path from 'node:path';
import type {
  LoadedExport,
  NormalizedStep,
  ParsedWorkflow,
  PipedreamManifest,
  PipedreamRawStep,
  PipedreamRawTrigger,
  PipedreamRawWorkflow,
  RuntimeLang,
} from './types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function detectRuntimeLang(runtimeRaw: string, code: string, usesKey: string): RuntimeLang {
  const r = runtimeRaw.toLowerCase();
  if (r.includes('python') || r.startsWith('py')) return 'python';
  if (r.includes('node') || r.includes('js') || r.includes('ts') || r.includes('deno')) return 'node';
  const u = usesKey.toLowerCase();
  if (u.endsWith('.py')) return 'python';
  if (u.endsWith('.js') || u.endsWith('.mjs') || u.endsWith('.cjs') || u.endsWith('.ts')) return 'node';
  if (code) {
    if (/\bdef\s+handler\s*\(|\bos\.environ\b|\bimport\s+requests\b/.test(code)) return 'python';
    if (/\bdefineComponent\b|\bexport\s+default\b|\bprocess\.env\b/.test(code)) return 'node';
  }
  return r ? 'other' : 'unknown';
}

function extractUsesKey(uses: PipedreamRawStep['uses'], componentKey?: string): string {
  if (typeof uses === 'string' && uses.trim()) return uses.trim();
  if (isRecord(uses) && typeof uses.key === 'string' && uses.key.trim()) {
    const version = typeof uses.version === 'string' && uses.version.trim() ? `@${uses.version.trim()}` : '';
    return `${uses.key.trim()}${version}`;
  }
  if (typeof componentKey === 'string' && componentKey.trim()) return componentKey.trim();
  return '';
}

function tryReadSiblingCodeFile(workflowFilePath: string, relativeRef: string): string | null {
  if (!relativeRef.startsWith('./') && !relativeRef.startsWith('../')) return null;
  const workflowDir = path.dirname(path.resolve(workflowFilePath));
  const resolved = path.resolve(workflowDir, relativeRef);
  // Guard against path traversal outside workflow directory
  if (!resolved.startsWith(workflowDir + path.sep) && resolved !== workflowDir) {
    return null;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return null;
  }
  return fs.readFileSync(resolved, 'utf8');
}

function normalizeStep(
  raw: PipedreamRawStep,
  fallbackIndex: number,
  sourcePath: string,
  inDeploymentBranch: string | null,
  parseWarnings: string[],
): NormalizedStep[] {
  const results: NormalizedStep[] = [];
  const name = (typeof raw.namespace === 'string' && raw.namespace.trim())
    || (typeof raw.name === 'string' && raw.name.trim())
    || (typeof raw.id === 'string' && raw.id.trim())
    || `step_${fallbackIndex + 1}`;

  const props = isRecord(raw.configured_props)
    ? raw.configured_props
    : isRecord(raw.props)
      ? raw.props
      : {};

  const usesKey = extractUsesKey(raw.uses, raw.component_key);
  let code = '';
  if (typeof raw.code === 'string') {
    code = raw.code;
  } else if (isRecord(raw.uses) && typeof raw.uses.code === 'string') {
    code = raw.uses.code;
  } else if (typeof raw.uses === 'string' && (raw.uses.startsWith('./') || raw.uses.endsWith('.js') || raw.uses.endsWith('.py'))) {
    const externalCode = tryReadSiblingCodeFile(sourcePath, raw.uses);
    if (externalCode !== null) {
      code = externalCode;
    } else if (raw.uses.startsWith('./')) {
      parseWarnings.push(`Step "${name}" references local code file "${raw.uses}" which was not found alongside "${path.basename(sourcePath)}".`);
    }
  }

  const runtimeRaw = typeof raw.runtime === 'string'
    ? raw.runtime
    : typeof raw.lang === 'string'
      ? raw.lang
      : '';

  const lang = detectRuntimeLang(runtimeRaw, code, usesKey);

  results.push({
    name,
    type: typeof raw.type === 'string' ? raw.type : '',
    runtimeRaw,
    lang,
    usesKey,
    code,
    props,
    disabled: Boolean(raw.disabled),
    inDeploymentBranch,
    rawKeys: Object.keys(raw),
  });

  if (Array.isArray(raw.steps)) {
    raw.steps.forEach((child, idx) => {
      if (isRecord(child)) {
        results.push(
          ...normalizeStep(
            child as PipedreamRawStep,
            idx,
            sourcePath,
            inDeploymentBranch ?? `${name}:nested`,
            parseWarnings,
          ),
        );
      }
    });
  }

  return results;
}

function deriveWorkflowId(raw: PipedreamRawWorkflow, sourcePath: string): string {
  if (typeof raw.hashid === 'string' && raw.hashid.trim()) return raw.hashid.trim();
  if (typeof raw.id === 'string' && raw.id.trim()) return raw.id.trim();
  const base = path.basename(sourcePath, path.extname(sourcePath));
  const match = base.match(/(p_[A-Za-z0-9]+)$/);
  return match ? match[1] : base;
}

export function parseWorkflowObject(rawUnknown: unknown, sourcePath: string): ParsedWorkflow {
  if (!isRecord(rawUnknown)) {
    throw new Error(`Invalid workflow JSON in "${sourcePath}": expected a top-level JSON object.`);
  }
  const raw = rawUnknown as PipedreamRawWorkflow;
  const parseWarnings: string[] = [];

  if (typeof raw.schema === 'string' && raw.schema.includes('project-export')) {
    throw new Error(`"${sourcePath}" is a project manifest.json, not a single workflow JSON. Pass the parent directory instead.`);
  }

  const triggers: PipedreamRawTrigger[] = Array.isArray(raw.triggers)
    ? raw.triggers.filter((t): t is PipedreamRawTrigger => isRecord(t))
    : [];

  if (!Array.isArray(raw.triggers)) {
    parseWarnings.push('Missing or non-array "triggers" field; workflow treated as having no explicit triggers.');
  }

  const steps: NormalizedStep[] = [];
  if (Array.isArray(raw.steps)) {
    raw.steps.forEach((step, idx) => {
      if (isRecord(step)) {
        steps.push(...normalizeStep(step as PipedreamRawStep, idx, sourcePath, null, parseWarnings));
      }
    });
  } else {
    parseWarnings.push('Missing or non-array "steps" field; workflow treated as having no steps.');
  }

  if (raw.deployments) {
    if (Array.isArray(raw.deployments)) {
      raw.deployments.forEach((dep, dIdx) => {
        if (isRecord(dep) && Array.isArray(dep.steps)) {
          const branchId = typeof dep.id === 'string' ? dep.id : `deployment_${dIdx + 1}`;
          dep.steps.forEach((step, sIdx) => {
            if (isRecord(step)) {
              steps.push(...normalizeStep(step as PipedreamRawStep, sIdx, sourcePath, branchId, parseWarnings));
            }
          });
        }
      });
    } else if (isRecord(raw.deployments)) {
      for (const [depId, depValue] of Object.entries(raw.deployments)) {
        if (isRecord(depValue) && Array.isArray(depValue.steps)) {
          depValue.steps.forEach((step, sIdx) => {
            if (isRecord(step)) {
              steps.push(...normalizeStep(step as PipedreamRawStep, sIdx, sourcePath, depId, parseWarnings));
            }
          });
        }
      }
    }
  }

  const workflowId = deriveWorkflowId(raw, sourcePath);
  const name = (typeof raw.name === 'string' && raw.name.trim()) || workflowId;

  return {
    sourcePath,
    workflowId,
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    schema: typeof raw.schema === 'string' ? raw.schema : 'unknown',
    inactive: Boolean(raw.inactive),
    settings: isRecord(raw.settings) ? raw.settings : {},
    triggers,
    steps,
    parseWarnings,
  };
}

function assertJsonFile(filePath: string): void {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.yaml' || ext === '.yml') {
    throw new Error(
      `YAML file "${filePath}" is not parsed directly because this kit has zero external dependencies. Export JSON from https://connect.pipedream.com/@/workflows-export (available until 2027-04-30) or convert YAML to JSON first.`,
    );
  }
  if (ext !== '.json') {
    throw new Error(`Unsupported file extension "${ext}" for "${filePath}". Expected a .json workflow file or export directory.`);
  }
}

function readJsonFile(filePath: string): unknown {
  const content = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse JSON in "${filePath}": ${msg}`);
  }
}

function collectJsonFilesRecursive(dirPath: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectJsonFilesRecursive(full));
    } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.json') {
      found.push(full);
    }
  }
  return found.sort();
}

function findManifestFile(dirPath: string): string | null {
  const direct = path.join(dirPath, 'manifest.json');
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const sample = path.join(dirPath, 'sample-manifest.json');
  if (fs.existsSync(sample) && fs.statSync(sample).isFile()) return sample;
  return null;
}

export function loadExportPath(inputPath: string): LoadedExport {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Input path does not exist: "${resolved}"`);
  }
  const stat = fs.statSync(resolved);

  if (stat.isFile()) {
    assertJsonFile(resolved);
    const data = readJsonFile(resolved);
    const wf = parseWorkflowObject(data, resolved);
    return {
      rootPath: resolved,
      isDirectory: false,
      manifest: null,
      workflows: [wf],
      manifestIssues: [],
    };
  }

  if (!stat.isDirectory()) {
    throw new Error(`Input path must be a JSON file or directory: "${resolved}"`);
  }

  const manifestPath = findManifestFile(resolved);
  let manifest: PipedreamManifest | null = null;
  const manifestIssues: string[] = [];
  const loadedPaths = new Set<string>();
  const workflows: ParsedWorkflow[] = [];

  if (manifestPath) {
    const rawManifest = readJsonFile(manifestPath);
    if (isRecord(rawManifest)) {
      manifest = rawManifest as PipedreamManifest;
      if (manifest.truncated) {
        manifestIssues.push(
          `Export manifest is TRUNCATED${manifest.truncated_reason ? `: ${manifest.truncated_reason}` : ''}. Some workflows may be missing.`,
        );
      }
      if (Array.isArray(manifest.workflows)) {
        for (const entry of manifest.workflows) {
          const label = entry.name || entry.hashid || entry.path || 'unknown';
          if (entry.status && entry.status !== 'exported') {
            manifestIssues.push(`Manifest workflow "${label}" status="${entry.status}" (not exported).`);
            continue;
          }
          if (Array.isArray(entry.warnings)) {
            for (const w of entry.warnings) {
              manifestIssues.push(`Manifest warning for "${label}": ${w}`);
            }
          }
          if (entry.path) {
            const candidate = path.resolve(resolved, entry.path);
            if (!candidate.startsWith(resolved + path.sep) && candidate !== resolved) {
              manifestIssues.push(`Skipped unsafe manifest path outside root: "${entry.path}".`);
              continue;
            }
            if (!fs.existsSync(candidate)) {
              manifestIssues.push(`Manifest lists "${entry.path}" (${label}) but file is missing from directory.`);
              continue;
            }
            loadedPaths.add(candidate);
            workflows.push(parseWorkflowObject(readJsonFile(candidate), candidate));
          }
        }
      }
    }
  }

  for (const jsonFile of collectJsonFilesRecursive(resolved)) {
    if (manifestPath && path.resolve(jsonFile) === path.resolve(manifestPath)) continue;
    if (loadedPaths.has(path.resolve(jsonFile))) continue;
    const raw = readJsonFile(jsonFile);
    if (isRecord(raw) && typeof raw.schema === 'string' && raw.schema.includes('project-export')) {
      continue;
    }
    workflows.push(parseWorkflowObject(raw, jsonFile));
  }

  if (workflows.length === 0) {
    throw new Error(`No workflow JSON files found in directory "${resolved}".`);
  }

  return {
    rootPath: resolved,
    isDirectory: true,
    manifest,
    workflows,
    manifestIssues,
  };
}
