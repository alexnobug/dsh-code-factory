/**
 * redact.ts — bounded, dependency-free secret redaction for durable chat text.
 *
 * Reports, mailbox rows and gate details are persisted and shown to the team;
 * credentials pasted into them must not be copied there verbatim. This is a
 * best-effort pattern scrubber, not a guarantee: it covers common API keys,
 * bearer tokens, password assignments and PEM private key blocks.
 */

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const PATTERNS: readonly [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{10,}\b/g, 'sk-***'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, 'gh*_***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***'],
  [/\b(password|passwd|pwd|token|api[_-]?key|secret)\s*[:=]\s*["']?([^\s"',;]{4,})/gi, '$1=***'],
]

export function redactSecrets(text: string): string {
  let out = text.replace(PRIVATE_KEY, '[PRIVATE KEY REDACTED]')
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out
}
