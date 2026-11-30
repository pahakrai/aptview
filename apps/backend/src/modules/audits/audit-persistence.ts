import { db } from '../../database/client';
import { aiAudits, scopeViolations } from '../../database/schema';
import { AuditVerdict } from '@aigov/shared-types';

/**
 * audit-persistence.ts — shared persistence for audit results.
 *
 * Every audit engine (inline / sandbox / sdk / deepseek / flow) wrote the same
 * two inserts by hand: an `ai_audits` row plus an optional `scope_violations`
 * row. This module centralizes that so the engines only pass a normalized
 * record and (optionally) the scope-creep details.
 */

/** Normalized audit record — the exact columns written to ai_audits. */
export interface AuditRecord {
  organizationId: string;
  repositoryId: string;
  prNumber: number;
  prTitle: string;
  commitSha: string;
  verdict: AuditVerdict;
  totalViolations: number;
  errorCount: number;
  warningCount: number;
  scopeCreepDetected: boolean;
  complianceScore: number | null;
  efficiencyScore: number | null;
  coverageScore: number | null;
  actualLoc: number;
  estimatedLoc: number;
  auditDurationMs: number;
}

/** Details for the scope_violations row written when scope creep is detected. */
export interface ScopeViolationRecord {
  filePath: string;
  description: string;
  actualLoc: number;
  expectedLoc: number;
}

/**
 * Insert the audit row and, when scope creep is detected, its scope-violation
 * row. Returns the new audit id. Pass `scopeViolation: null` (or omit) when
 * there is nothing to record.
 */
export async function persistAudit(
  record: AuditRecord,
  scopeViolation?: ScopeViolationRecord | null,
): Promise<{ id: string }> {
  const [audit] = await db
    .insert(aiAudits)
    .values({ ...record, completedAt: new Date() })
    .returning({ id: aiAudits.id });

  if (record.scopeCreepDetected && scopeViolation) {
    await db.insert(scopeViolations).values({
      auditId: audit.id,
      violationType: 'loc_explosion',
      filePath: scopeViolation.filePath,
      description: scopeViolation.description,
      actualLoc: scopeViolation.actualLoc,
      expectedLoc: scopeViolation.expectedLoc,
    });
  }

  return audit;
}
