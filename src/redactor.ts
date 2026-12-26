const SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'openai_key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'stripe_live_key', regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g },
  { label: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { label: 'github_pat', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { label: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { label: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'bearer_token', regex: /Bearer\s+[A-Za-z0-9._\-+/=]{16,}/gi },
  { label: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'anthropic_key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'sendgrid_key', regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { label: 'twilio_key', regex: /\bSK[a-f0-9]{32}\b/g },
  { label: 'jwt_token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

const SENSITIVE_KEY_NAME = /(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|authorization|webhook[_-]?secret|client[_-]?secret)/i;

export function detectSecretLabels(text: string): string[] {
  const hits = new Set<string>();
  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(text)) {
      hits.add(pattern.label);
    }
  }
  return [...hits];
}

export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    result = result.replace(pattern.regex, (match) => {
      if (match.toLowerCase().startsWith('bearer ')) {
        return 'Bearer [REDACTED]';
      }
      return `[REDACTED_${pattern.label.toUpperCase()}]`;
    });
  }
  return result;
}

export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_NAME.test(key);
}

export function isPlaceholderOrExpression(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === '<redacted>' || trimmed === '[REDACTED]') return true;
  if (/^\{\{.*\}\}$/.test(trimmed)) return true;
  if (/^process\.env\./.test(trimmed)) return true;
  if (/^env\./.test(trimmed)) return true;
  if (/^\$[A-Z0-9_]+$/.test(trimmed)) return true;
  if (/^<[^>]+>$/.test(trimmed)) return true;
  return false;
}

export function sanitizePropValueForReport(key: string, value: unknown): string {
  if (typeof value === 'string') {
    if (value === '<redacted>') return '<redacted>';
    if (detectSecretLabels(value).length > 0) return '[REDACTED_SECRET]';
    if (isSensitiveKeyName(key) && !isPlaceholderOrExpression(value)) {
      return '[REDACTED_SENSITIVE_VALUE]';
    }
    return redactSecrets(value);
  }
  return String(value);
}

export function findHardcodedSecretLocations(
  obj: unknown,
  location: string,
  out: Set<string>,
): void {
  if (typeof obj === 'string') {
    const labels = detectSecretLabels(obj);
    for (const label of labels) {
      out.add(`${location} (${label})`);
    }
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => findHardcodedSecretLocations(item, `${location}[${idx}]`, out));
    return;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const nextLoc = `${location}.${k}`;
      if (typeof v === 'string' && isSensitiveKeyName(k) && !isPlaceholderOrExpression(v)) {
        if (v.length >= 12) {
          out.add(`${nextLoc} (sensitive_key_literal)`);
          continue;
        }
      }
      findHardcodedSecretLocations(v, nextLoc, out);
    }
  }
}
