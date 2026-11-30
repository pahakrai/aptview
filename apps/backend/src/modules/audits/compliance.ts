import { AuditVerdict } from '@aigov/shared-types';

/**
 * compliance.ts — shared, pure helpers for normalizing code-compliance output.
 *
 * Every audit engine (inline / sandbox / sdk / deepseek / flow) produces a
 * compliance verdict plus 0–100 scores. The LLM-backed engines return
 * loosely-shaped JSON (often wrapped in markdown fences or prefixed with
 * prose), so this module is the single source of truth for:
 *
 *   - clampScore()        — clamp any score into the 0–100 integer range
 *   - toVerdict()         — map a loose verdict string onto AuditVerdict
 *   - extractJsonObject() — pull a JSON object out of raw LLM output
 *   - parseComplianceJson() — extract + type-cast in one call
 *   - scoreGuidelines()   — the compliance formula: % of guidelines passed
 *
 * Pure functions only — no I/O — so they are trivially unit-testable.
 */

/**
 * Clamp any numeric score to the 0–100 integer range. Returns null for
 * missing/non-numeric input so callers can distinguish "unknown" from 0.
 */
export function clampScore(value: number | null | undefined): number | null {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Map a loose verdict string onto the AuditVerdict enum.
 * Unknown/missing values default to WARNING (the safe middle ground).
 */
export function toVerdict(value: string | undefined | null): AuditVerdict {
  if (value === 'pass') return AuditVerdict.PASS;
  if (value === 'fail') return AuditVerdict.FAIL;
  return AuditVerdict.WARNING;
}

/**
 * Extract the outermost JSON object from raw LLM output. Handles markdown code
 * fences (```json ... ```) and leading/trailing prose. Returns null when no
 * parseable JSON object is present.
 */
export function extractJsonObject(raw: string): unknown {
  const fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  const candidate = fence ? fence[1] : raw;
  const match = candidate.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as unknown;
  } catch {
    return null;
  }
}

/**
 * Extract a JSON object from raw LLM output and cast it to the expected shape.
 * Convenience over extractJsonObject for typed call sites; returns null when
 * the output is missing or unparseable.
 */
export function parseComplianceJson<T>(raw: string): T | null {
  const obj = extractJsonObject(raw);
  return obj === null ? null : (obj as T);
}

/**
 * Compliance score: % of active guidelines that passed (no violation detected).
 * Returns null when there are no active guidelines (compliance is undefined,
 * not 0), matching the inline engine's historical behavior.
 */
export function scoreGuidelines(
  activeCount: number,
  violatedCount: number,
): number | null {
  if (activeCount <= 0) return null;
  const passed = Math.max(0, activeCount - violatedCount);
  return clampScore((passed / activeCount) * 100);
}
