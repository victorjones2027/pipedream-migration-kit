export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type TriggerKind =
  | 'http'
  | 'timer'
  | 'source'
  | 'email'
  | 'form'
  | 'unknown';

export type StepKind =
  | 'code'
  | 'http_action'
  | 'app_action'
  | 'control_flow'
  | 'unknown';

export type RuntimeLang = 'node' | 'python' | 'other' | 'unknown';

export interface PipedreamManifestWorkflowEntry {
  hashid?: string;
  name?: string;
  path?: string;
  status?: 'exported' | 'skipped_never_deployed' | 'skipped_export_limit' | string;
  warnings?: string[];
}

export interface PipedreamManifest {
  schema?: string;
  workflow_schema?: string;
  project_hashid?: string;
  exported_at?: string;
  truncated?: boolean;
  truncated_reason?: string | null;
  limits?: Record<string, unknown>;
  workflows?: PipedreamManifestWorkflowEntry[];
}

export interface PipedreamRawTrigger {
  id?: string;
  name?: string;
  namespace?: string;
  type?: string;
  key?: string;
  component_key?: string;
  uses?: string | { registry?: string | boolean; key?: string; version?: string };
  disabled?: boolean;
  props?: Record<string, unknown>;
  configured_props?: Record<string, unknown>;
  schedule?: Record<string, unknown>;
  timer?: Record<string, unknown>;
  http?: Record<string, unknown>;
}

export interface PipedreamRawStep {
  id?: string;
  name?: string;
  namespace?: string;
  type?: string;
  runtime?: string;
  lang?: string;
  uses?: string | { registry?: string | boolean; key?: string; version?: string; code?: string };
  component_key?: string;
  code?: string;
  disabled?: boolean;
  props?: Record<string, unknown>;
  configured_props?: Record<string, unknown>;
  branches?: Record<string, unknown>;
  steps?: PipedreamRawStep[];
}

export interface PipedreamRawWorkflow {
  schema?: string;
  id?: string;
  hashid?: string;
  name?: string;
  description?: string;
  inactive?: boolean;
  settings?: Record<string, unknown>;
  triggers?: PipedreamRawTrigger[];
  steps?: PipedreamRawStep[];
  deployments?: Record<string, { steps?: PipedreamRawStep[] }> | Array<{ id?: string; steps?: PipedreamRawStep[] }>;
}

export interface ParsedWorkflow {
  sourcePath: string;
  workflowId: string;
  name: string;
  description: string;
  schema: string;
  inactive: boolean;
  settings: Record<string, unknown>;
  triggers: PipedreamRawTrigger[];
  steps: NormalizedStep[];
  parseWarnings: string[];
}

export interface NormalizedStep {
  name: string;
  type: string;
  runtimeRaw: string;
  lang: RuntimeLang;
  usesKey: string;
  code: string;
  props: Record<string, unknown>;
  disabled: boolean;
  inDeploymentBranch: string | null;
  rawKeys: string[];
}

export interface LoadedExport {
  rootPath: string;
  isDirectory: boolean;
  manifest: PipedreamManifest | null;
  workflows: ParsedWorkflow[];
  manifestIssues: string[];
}

export interface AuditedTrigger {
  id: string;
  name: string;
  kind: TriggerKind;
  disabled: boolean;
  method?: string;
  customResponse?: boolean;
  cron?: string;
  timezone?: string;
  intervalSeconds?: number;
  sourceApp?: string;
  authProvisionIds: string[];
  migrationTarget: string;
  notes: string[];
}

export interface AuditedStep {
  index: number;
  name: string;
  kind: StepKind;
  lang: RuntimeLang;
  runtime: string;
  componentKey: string;
  disabled: boolean;
  inBranch: string | null;
  hasInlineCode: boolean;
  envVars: string[];
  oauthApps: OAuthDependency[];
  dataStores: DataStoreDependency[];
  flowHelpers: string[];
  usesRespond: boolean;
  usesFiles: boolean;
  usesServiceDb: boolean;
  usesSendHelpers: string[];
  externalWebhooks: string[];
  stepReferences: string[];
  redactedSecretsFound: string[];
  httpSpec: HttpRequestSpec | null;
  migrationNote: string;
}

export interface OAuthDependency {
  app: string;
  authProvisionId: string;
  location: string;
}

export interface DataStoreDependency {
  binding: string;
  storeId: string;
  location: string;
}

export interface HttpRequestSpec {
  method: string;
  url: string;
  headers: Record<string, string>;
  hasAuthHeader: boolean;
  bodyHint: string | null;
}

export interface RiskFinding {
  code: string;
  severity: RiskLevel;
  message: string;
  recommendation: string;
}

export interface WorkflowAuditReport {
  workflowId: string;
  name: string;
  schema: string;
  sourcePath: string;
  inactive: boolean;
  triggers: AuditedTrigger[];
  steps: AuditedStep[];
  summary: {
    triggerCount: number;
    stepCount: number;
    codeStepCount: number;
    nodeStepCount: number;
    pythonStepCount: number;
    appActionCount: number;
    httpActionCount: number;
    branchStepCount: number;
    envVars: string[];
    oauthApps: OAuthDependency[];
    dataStores: DataStoreDependency[];
    flowHelpers: string[];
    externalWebhooks: string[];
    usesRespond: boolean;
    usesFiles: boolean;
    usesServiceDb: boolean;
    redactedSecretCount: number;
    potentialHardcodedSecrets: string[];
  };
  risk: {
    score: number;
    level: RiskLevel;
    findings: RiskFinding[];
    suggestedTier: {
      name: string;
      priceRangeUsd: string;
      rationale: string;
    };
  };
  warnings: string[];
}

export interface ProjectAuditReport {
  generatedAt: string;
  toolVersion: string;
  inputPath: string;
  manifest: PipedreamManifest | null;
  manifestIssues: string[];
  workflows: WorkflowAuditReport[];
  totals: {
    workflowCount: number;
    highestRisk: RiskLevel;
    uniqueEnvVars: string[];
    uniqueOAuthApps: string[];
    uniqueDataStores: string[];
    totalExternalWebhooks: number;
    skippedInManifest: number;
  };
}

export interface N8nNode {
  parameters: Record<string, unknown>;
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  disabled?: boolean;
  webhookId?: string;
}

export interface N8nConnectionEdge {
  node: string;
  type: 'main';
  index: number;
}

export interface N8nWorkflow {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, { main: N8nConnectionEdge[][] }>;
  pinData: Record<string, unknown>;
  active: boolean;
  settings: {
    executionOrder: 'v1';
  };
  meta: {
    generatedBy: string;
    sourceWorkflowId: string;
    sourceSchema: string;
    migrationNotes: string[];
  };
}

export interface WorkerSkeletonResult {
  workflowId: string;
  slug: string;
  workerCode: string;
  wranglerToml: string;
  devVarsExample: string;
  migrationGuideMd: string;
  warnings: string[];
  compatibility: 'READY_WITH_ENV_FILL' | 'PARTIAL_MANUAL_STEPS' | 'NOT_RECOMMENDED_AS_SINGLE_WORKER';
}
