import { Box, Typography } from '@mui/material';
import { ReactNode } from 'react';
import { TRUST_DOMAIN_CONDITION_KEY } from '../../lib/analyze';
import {
  hasTrustDomains,
  isEmptyBlock,
  OPERATION_FIELDS,
  RuleField,
  SOURCE_FIELDS,
  TRUST_DOMAIN_CONDITION_NOTE,
  TRUST_DOMAIN_NOTE,
  unknownFields,
} from '../../lib/authzRule';
import { AuthorizationRule } from '../../resources/types';
import { InlineSpec } from '../common/InlineSpec';
import { ChipList } from '../common/SpecSection';

/**
 * Compact renderers for AuthorizationPolicy rules.
 *
 * The generic spec tree was technically complete but unreadable here: every
 * `from`/`to` entry became a collapsible `[0]` node, and each field another
 * level of chevrons and guide lines, so three facts filled 250px of vertical
 * space and the tree chrome outweighed the content. These render the same data
 * as short labelled lines, which is closer to how the policy actually reads.
 */

/** Case-insensitive substring match, the same rule the filter box advertises. */
export function matches(value: string, filter: string): boolean {
  return value.toLowerCase().includes(filter.toLowerCase());
}

function applyFilter(items: string[] | undefined, filter?: string): string[] | undefined {
  if (!items || !filter) return items;
  return items.filter(i => matches(i, filter));
}

/** One labelled line: `namespace   shop`. Negated fields are marked and red. */
function Field({
  label,
  items,
  negated,
  filter,
}: {
  label: string;
  items?: string[];
  negated?: boolean;
  filter?: string;
}) {
  const all = items ?? [];
  const shown = applyFilter(items, filter) ?? [];
  if (shown.length === 0) return null;
  const hiddenByFilter = all.length - shown.length;
  return (
    <Box sx={{ display: 'flex', gap: 1, alignItems: 'baseline', mb: 0.5, minWidth: 0 }}>
      <Typography
        variant="caption"
        sx={{
          // Wide enough for the longest label, "not service account".
          minWidth: '8.5rem',
          flexShrink: 0,
          fontWeight: 600,
          color: negated ? 'error.main' : 'text.secondary',
        }}
      >
        {negated ? `not ${label}` : label}
      </Typography>
      <Box sx={{ minWidth: 0 }}>
        <ChipList items={shown} max={8} color={negated ? 'error' : undefined} />
        {hiddenByFilter > 0 && (
          <Typography variant="caption" color="text.disabled">
            {hiddenByFilter} more hidden by the filter
          </Typography>
        )}
      </Box>
    </Box>
  );
}

function Any({ children }: { children: ReactNode }) {
  return (
    <Typography variant="body2" color="text.disabled">
      {children}
    </Typography>
  );
}

/** Separates alternative blocks, which Istio ORs together. */
function Or() {
  return (
    <Typography variant="caption" color="text.disabled" sx={{ display: 'block', my: 0.5 }}>
      or
    </Typography>
  );
}

/**
 * One `source` or `operation`: a line per field it sets, then any field this
 * plugin does not know, as written, so that nothing narrowing the rule is hidden.
 */
function Block({
  block,
  fields,
  filter,
  any,
}: {
  block: Record<string, unknown> | undefined;
  fields: RuleField[];
  filter?: string;
  any: string;
}) {
  if (isEmptyBlock(block)) return <Any>{any}</Any>;
  const unknown = unknownFields(block, fields);
  return (
    <>
      {fields.map(f => {
        const items = block?.[f.key];
        return Array.isArray(items) ? (
          <Field
            key={`${f.key}`}
            label={f.label}
            items={items.map(String)}
            filter={filter}
            negated={f.negated}
          />
        ) : null;
      })}
      {Object.keys(unknown).length > 0 && <InlineSpec value={unknown} />}
    </>
  );
}

export function RuleSourceCell({ rule, filter }: { rule: AuthorizationRule; filter?: string }) {
  if (!rule.from || rule.from.length === 0) return <Any>any source</Any>;

  return (
    <Box sx={{ minWidth: 0 }}>
      {rule.from.map((from, i) => (
        <Box key={i}>
          {i > 0 && <Or />}
          <Block block={from?.source} fields={SOURCE_FIELDS} filter={filter} any="any source" />
          {hasTrustDomains(from?.source) && (
            <Typography variant="caption" color="warning.main" sx={{ display: 'block' }}>
              {TRUST_DOMAIN_NOTE}
            </Typography>
          )}
        </Box>
      ))}
    </Box>
  );
}

export function RuleOperationCell({ rule, filter }: { rule: AuthorizationRule; filter?: string }) {
  if (!rule.to || rule.to.length === 0) return <Any>any operation</Any>;

  return (
    <Box sx={{ minWidth: 0 }}>
      {rule.to.map((to, i) => (
        <Box key={i}>
          {i > 0 && <Or />}
          <Block
            block={to?.operation}
            fields={OPERATION_FIELDS}
            filter={filter}
            any="any operation"
          />
        </Box>
      ))}
    </Box>
  );
}

export function RuleConditionCell({ rule, filter }: { rule: AuthorizationRule; filter?: string }) {
  const conditions = (rule.when ?? []).filter(
    c =>
      !filter ||
      matches(c.key ?? '', filter) ||
      [...(c.values ?? []), ...(c.notValues ?? [])].some(v => matches(v, filter))
  );
  if (conditions.length === 0) return <Any>—</Any>;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }}>
      {conditions.map((cond, i) => (
        <Box key={i} sx={{ minWidth: 0 }}>
          <Typography
            variant="caption"
            sx={{ fontFamily: 'monospace', display: 'block', color: 'text.secondary' }}
          >
            {cond.key}
          </Typography>
          {cond.key === TRUST_DOMAIN_CONDITION_KEY && (
            <Typography variant="caption" color="warning.main" sx={{ display: 'block' }}>
              {TRUST_DOMAIN_CONDITION_NOTE}
            </Typography>
          )}
          {/* Both lists may be set: the value has to match one of `values` and none of `notValues`. */}
          {cond.values && cond.values.length > 0 && <ChipList items={cond.values} max={8} />}
          {cond.notValues && cond.notValues.length > 0 && (
            <Box sx={{ display: 'flex', gap: 0.75, alignItems: 'baseline', minWidth: 0 }}>
              <Typography variant="caption" sx={{ fontWeight: 600, color: 'error.main' }}>
                not
              </Typography>
              <Box sx={{ minWidth: 0 }}>
                <ChipList items={cond.notValues} max={8} color="error" />
              </Box>
            </Box>
          )}
        </Box>
      ))}
    </Box>
  );
}
