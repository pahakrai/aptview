/**
 * tool-catalog.ts — centralized registry of in-process skills an orchestrator
 * agent can call. Each skill declares a config schema so the design UI can
 * render a per-tool configuration form and store instance values in
 * toolChain.toolConfig.
 */

import type { ToolCatalogEntry, ToolConfigField } from '@aigov/shared-types';

export interface ToolDef extends ToolCatalogEntry {
  handler?: (args: Record<string, unknown>, ctx: Record<string, unknown>) => string;
}

function field(
  key: string,
  label: string,
  type: ToolConfigField['type'],
  extra: Partial<ToolConfigField> = {},
): ToolConfigField {
  return { key, label, type, ...extra };
}

/** Declared enforcement policy for a guardrail skill. */
function enforcementField(
  defaultValue: 'strict_block' | 'sanitize_or_halt' | 'advisory',
): ToolConfigField {
  return field('enforcement', 'Enforcement', 'enum', {
    enumValues: ['strict_block', 'sanitize_or_halt', 'advisory'],
    default: defaultValue,
    description: 'How the runner enforces this guardrail.',
  });
}

export const REVIEW_SKILLS: ToolDef[] = [
  {
    kind: 'skill',
    name: 'search_guidelines',
    description: 'Search the configured coding standards for ones matching a keyword.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Keyword to search for.' } },
      required: ['query'],
    },
    configSchema: {
      fields: [
        field('maxResults', 'Max results', 'number', { default: 10, description: 'Cap the number of guidelines returned.' }),
        field('defaultQuery', 'Default query', 'string', { description: 'Keyword applied when the model passes no query.' }),
        enforcementField('advisory'),
      ],
    },
    handler: (args, ctx) => {
      const cfg = (ctx.toolConfig ?? {}) as Record<string, unknown>;
      const q = String(args.query ?? cfg.defaultQuery ?? '').toLowerCase();
      const maxResults = typeof cfg.maxResults === 'number' ? cfg.maxResults : 10;
      const guidelines =
        (ctx.guidelines as Array<{
          name: string;
          severity: string;
          pattern: string;
          description?: string | null;
        }>) ?? [];
      const hits = guidelines.filter(
        (g) =>
          !q ||
          g.name.toLowerCase().includes(q) ||
          (g.description ?? '').toLowerCase().includes(q) ||
          g.pattern.toLowerCase().includes(q),
      );
      const limited = maxResults > 0 ? hits.slice(0, maxResults) : hits;
      if (limited.length === 0) return 'No matching guidelines.';
      return limited
        .map((g) => g.name + ' [' + g.severity + ']: ' + (g.description || g.pattern))
        .join('\n');
    },
  },
  {
    kind: 'skill',
    name: 'assess_diff_size',
    description: 'Return added/removed line counts for scope assessment.',
    parameters: { type: 'object', properties: {} },
    configSchema: {
      fields: [
        field('countContextLines', 'Count context lines', 'boolean', { default: false, description: 'Also count unchanged context lines in the diff.' }),
        enforcementField('advisory'),
      ],
    },
    handler: (_args, ctx) => {
      const cfg = (ctx.toolConfig ?? {}) as Record<string, unknown>;
      const diff = String(ctx.diffContent ?? '');
      const lines = diff.split('\n');
      const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
      const removed = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
      let context = 0;
      if (cfg.countContextLines === true) {
        context = lines.filter((l) => l.startsWith(' ') && l.trim().length > 0).length;
      }
      return (
        'Added lines: ' +
        added +
        ', removed lines: ' +
        removed +
        (context > 0 ? ', context lines: ' + context : '') +
        ', total changed: ' +
        (added + removed + context)
      );
    },
  },
];

export function listSkillNames(): string[] {
  return REVIEW_SKILLS.map((s) => s.name);
}

/** All discoverable tools (skills), for the design UI catalog. */
export function listTools(): ToolDef[] {
  return [...REVIEW_SKILLS];
}

/** Build the DeepSeek function-calling schema for the enabled skills. */
export function buildSkillSchema(enabled: string[]): Array<Record<string, unknown>> {
  const defs = enabled.length === 0 ? REVIEW_SKILLS : REVIEW_SKILLS.filter((s) => enabled.includes(s.name));
  return defs.map((d) => ({
    type: 'function',
    function: { name: d.name, description: d.description, parameters: d.parameters },
  }));
}

/** Execute an in-process skill; returns null when the name is not a skill. */
export function executeSkill(
  name: string,
  args: Record<string, unknown>,
  ctx: Record<string, unknown>,
): string | null {
  const def = REVIEW_SKILLS.find((s) => s.name === name && s.kind === 'skill');
  if (!def || !def.handler) return null;
  try {
    return def.handler(args, ctx);
  } catch (err) {
    return 'Skill error: ' + (err as Error).message;
  }
}
