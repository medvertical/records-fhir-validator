import type { ElementDefinition } from '../core/structure-definition-types.js';

const BUILTIN_RESOURCE_PROPS = new Set([
  'id', 'meta', 'implicitRules', 'language', 'text', 'contained', 'extension', 'modifierExtension',
]);

export function splitTopLevelUnion(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === "'" && expression[i - 1] !== '\\') {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      else if (ch === '|' && depth === 0) {
        const part = expression.slice(start, i).trim();
        if (part) parts.push(part);
        start = i + 1;
      }
    }
  }
  const tail = expression.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function normalizeBranch(branch: string): string {
  return branch.replace(/\s+/g, ' ').trim();
}

function branchMatchesDerived(branch: string, derived: string): boolean {
  if (branch === derived || branch.startsWith(`${derived}.`)) return true;
  if (derived.startsWith('Resource.') || derived.startsWith('DomainResource.')) {
    const derivedRest = derived.slice(derived.indexOf('.') + 1);
    const branchDot = branch.indexOf('.');
    if (branchDot > 0) {
      const branchRest = branch.slice(branchDot + 1);
      if (branchRest === derivedRest || branchRest.startsWith(`${derivedRest}.`)) return true;
    }
  }
  return false;
}

export function areSearchExpressionsCompatible(
  expression: string,
  derivedExpression: string,
  activeBases: string[],
  derivedBases: string[],
): boolean {
  const branches = splitTopLevelUnion(expression).map(normalizeBranch);
  const derivedBranches = splitTopLevelUnion(derivedExpression).map(normalizeBranch);
  if (branches.length === 0 || derivedBranches.length === 0) return true;
  if (branches.length === derivedBranches.length && branches.every((b, idx) => b === derivedBranches[idx])) {
    return true;
  }

  const derivedIsAbstract = derivedBases.includes('Resource') || derivedBases.includes('DomainResource');
  const activeSubsetOfDerived = derivedIsAbstract
    || (derivedBases.length > 0 && activeBases.every(b => derivedBases.includes(b)));

  const applicableDerived = activeSubsetOfDerived && !activeBases.includes('Resource') && !activeBases.includes('DomainResource')
    ? derivedBranches.filter(branch => {
        const rootMatch = branch.match(/^([A-Z][A-Za-z0-9]*)\./);
        if (!rootMatch) return true;
        const root = rootMatch[1];
        if (root === 'Resource' || root === 'DomainResource') return true;
        return activeBases.includes(root);
      })
    : derivedBranches;

  if (applicableDerived.length === 0) return false;

  const everyBranchFitsDerived = branches.every(branch =>
    applicableDerived.some(derived => branchMatchesDerived(branch, derived)),
  );
  const everyDerivedCovered = applicableDerived.every(derived =>
    branches.some(branch => branchMatchesDerived(branch, derived)),
  );
  return everyBranchFitsDerived && everyDerivedCovered;
}

export function collectBaseProperties(
  baseType: string,
  elements: ElementDefinition[],
): Set<string> {
  const knownProps = new Set<string>(BUILTIN_RESOURCE_PROPS);
  const prefix = `${baseType}.`;
  for (const el of elements) {
    if (!el.path?.startsWith(prefix)) continue;
    const rest = el.path.slice(prefix.length);
    if (rest.includes('.')) continue;
    if (rest.endsWith('[x]')) {
      const stem = rest.slice(0, -3);
      knownProps.add(stem);
      for (const type of el.type ?? []) {
        if (type.code) {
          knownProps.add(`${stem}${type.code[0].toUpperCase()}${type.code.slice(1)}`);
        }
      }
    } else {
      knownProps.add(rest);
    }
  }
  return knownProps;
}

export function findInvalidBaseProperty(
  expression: string,
  baseType: string,
  knownProps: Set<string>,
): string | undefined {
  const branches = splitTopLevelUnion(expression);
  for (const branch of branches) {
    const match = branch.match(new RegExp(`^${escapeRegExp(baseType)}\\.([A-Za-z_][A-Za-z0-9_]*)(?!\\s*\\()`));
    if (!match) continue;
    const prop = match[1];
    if (!knownProps.has(prop)) return prop;
  }
  return undefined;
}

export function findInvalidExpressionRoot(
  expression: string,
  activeBases: string[],
  knownPropsByBase: Map<string, Set<string>>,
): string | undefined {
  if (activeBases.includes('Resource') || activeBases.includes('DomainResource')) return undefined;
  const activeSet = new Set(activeBases);
  const branches = splitTopLevelUnion(expression);
  for (const rawBranch of branches) {
    const branch = rawBranch.replace(/^\(+/, '').trim();
    const match = branch.match(/^([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/);
    if (!match) continue;
    const root = match[1];
    if (root === 'Resource' || root === 'DomainResource' || activeSet.has(root)) continue;
    let knownProp = false;
    for (const props of knownPropsByBase.values()) {
      if (props.has(root)) {
        knownProp = true;
        break;
      }
    }
    if (!knownProp) return root;
  }
  return undefined;
}

export function extractReferencedExtensionUrls(expression: string): string[] {
  const urls = new Set<string>();
  const matches = expression.matchAll(/\.extension\(\s*'([^']+)'\s*\)/g);
  for (const match of matches) {
    if (match[1]) urls.add(match[1]);
  }
  return [...urls];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
