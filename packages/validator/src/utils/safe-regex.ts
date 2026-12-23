/**
 * Static safety pre-flight for untrusted regular expressions from FHIR profiles,
 * inline Questionnaires, CodeSystem extensions, validation packs, advisor rules,
 * and FHIRPath `matches()`/`replaceMatches()` calls.
 *
 * JavaScript's RegExp engine is backtracking NFA without a timeout, so we reject
 * patterns with exponential backtracking shapes (backreferences, nested
 * quantifiers, or quantified alternations) and cap pattern/input lengths before
 * compiling or testing.
 */

export const MAX_SAFE_REGEX_PATTERN_LENGTH = 1_024;
export const MAX_SAFE_REGEX_INPUT_LENGTH = 8_192;
const MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH = 2;
const MAX_TOTAL_UNBOUNDED_QUANTIFIERS_PER_BRANCH = 16;
const MAX_ALTERNATION_GROUPS_PER_BRANCH = 6;
// Cap cumulative per-branch finite quantifier branching factor (∏(max - min + 1))
// to block bounded exponential ReDoS like `a{0,19}{6}` or `a?{35}a{35}`.
const MAX_BRANCH_BACKTRACK_PRODUCT = 4_096;

type BoundedAtomSpec =
  | { kind: 'negated-excluded'; chars: Set<string> }
  | { kind: 'digit' }
  | { kind: 'positive-ascii'; chars: Set<string> };

interface GroupState {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasOwnAlternation: boolean;
  hasLookaround: boolean;
  hasOptional: boolean;
  prevWasUnbounded: boolean;
  prevUnboundedAtom: BoundedAtomSpec | null;
  branchUnbounded: number;
  maxBranchUnbounded: number;
  branchTotalUnbounded: number;
  maxBranchTotalUnbounded: number;
  branchAltGroups: number;
  maxBranchAltGroups: number;
  branchBacktrackProduct: number;
  maxBranchBacktrackProduct: number;
}

interface QuantifierInfo {
  nextIndex: number;
  repeatsMultiple: boolean;
  isOptional: boolean;
  isUnbounded: boolean;
  minCount: number;
  finiteChoices: number;
}

function parseCharClassAtomSpec(body: string): BoundedAtomSpec | null {
  if (body.length === 0) return null;
  if (body[0] === '^') {
    const excluded = new Set<string>();
    let i = 1;
    while (i < body.length) {
      let ch: string | null = null;
      if (body[i] === '\\' && i + 1 < body.length) {
        const esc = body[i + 1];
        i += 2;
        if (!/[A-Za-z0-9]/.test(esc)) ch = esc;
      } else {
        ch = body[i];
        i += 1;
      }
      if (ch !== null && body[i] === '-' && i + 1 < body.length) {
        // Skip range syntax (`a-z`) rather than misclassifying range endpoints.
        i += body[i + 1] === '\\' ? 3 : 2;
        continue;
      }
      if (ch !== null) excluded.add(ch);
    }
    return excluded.size > 0 ? { kind: 'negated-excluded', chars: excluded } : null;
  }

  const matched = new Set<string>();
  let i = 0;
  while (i < body.length) {
    let ch: string;
    if (body[i] === '\\' && i + 1 < body.length) {
      const esc = body[i + 1];
      i += 2;
      if (esc === 'd') {
        for (let c = 48; c <= 57; c += 1) matched.add(String.fromCharCode(c));
        continue;
      }
      if (/[A-Za-z0-9]/.test(esc)) return null;
      ch = esc;
    } else {
      ch = body[i];
      i += 1;
    }
    if (body[i] === '-' && i + 1 < body.length) {
      let endCh: string;
      if (body[i + 1] === '\\' && i + 2 < body.length) {
        const esc = body[i + 2];
        if (/[A-Za-z0-9]/.test(esc)) return null;
        endCh = esc;
        i += 3;
      } else {
        endCh = body[i + 1];
        i += 2;
      }
      const startCode = ch.charCodeAt(0);
      const endCode = endCh.charCodeAt(0);
      if (startCode > endCode || endCode > 127) return null;
      for (let c = startCode; c <= endCode; c += 1) matched.add(String.fromCharCode(c));
      continue;
    }
    matched.add(ch);
  }
  return matched.size > 0 ? { kind: 'positive-ascii', chars: matched } : null;
}

function isDisjointDelimiter(atom: BoundedAtomSpec, literal: string): boolean {
  const lower = literal.toLowerCase();
  const upper = literal.toUpperCase();
  if (atom.kind === 'negated-excluded') {
    return atom.chars.has(lower) && atom.chars.has(upper);
  }
  if (atom.kind === 'digit') {
    return !/[0-9]/.test(lower) && !/[0-9]/.test(upper);
  }
  return !atom.chars.has(lower) && !atom.chars.has(upper);
}

function readQuantifierUpperBound(
  pattern: string,
  index: number,
): QuantifierInfo | null {
  const ch = pattern[index];
  if (ch === '+' || ch === '*') {
    const next = pattern[index + 1] === '?' ? index + 2 : index + 1;
    return {
      nextIndex: next,
      repeatsMultiple: true,
      isOptional: ch === '*',
      isUnbounded: true,
      minCount: ch === '+' ? 1 : 0,
      finiteChoices: 1,
    };
  }
  if (ch === '?') {
    const next = pattern[index + 1] === '?' ? index + 2 : index + 1;
    return { nextIndex: next, repeatsMultiple: false, isOptional: true, isUnbounded: false, minCount: 0, finiteChoices: 2 };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(index));
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = match[2] !== undefined;
    const max = hasComma
      ? (match[2] === '' ? Number.POSITIVE_INFINITY : Number(match[2]))
      : min;
    const span = Number.isFinite(max) ? Math.max(0, max - min) : Number.POSITIVE_INFINITY;
    const isUnbounded = !Number.isFinite(max) || span >= 20;
    return {
      nextIndex: index + match[0].length,
      repeatsMultiple: max > 1,
      isOptional: min === 0 && max === 1,
      isUnbounded,
      minCount: min,
      finiteChoices: isUnbounded ? 1 : span + 1,
    };
  }
  return null;
}

function recordAtomQuantifier(
  state: GroupState,
  quant: QuantifierInfo | null,
  atomSpec: BoundedAtomSpec | null = null,
  literalDelimiter: string | null = null,
): boolean {
  const isMandatoryBounded = !quant || (!quant.isUnbounded && quant.minCount >= 1);
  if (
    isMandatoryBounded
    && literalDelimiter !== null
    && state.prevWasUnbounded
    && state.prevUnboundedAtom
    && isDisjointDelimiter(state.prevUnboundedAtom, literalDelimiter)
  ) {
    // A mandatory literal disjoint from the preceding unbounded atom prevents
    // backtracking across the boundary (e.g. `[^@\s]+@` or `[0-9]+\.`).
    state.branchUnbounded = Math.max(0, state.branchUnbounded - 1);
  }

  if (!quant) {
    state.prevWasUnbounded = false;
    state.prevUnboundedAtom = null;
    return true;
  }
  if (quant.repeatsMultiple) state.hasQuantifier = true;
  else if (quant.isOptional) state.hasOptional = true;

  if (quant.isUnbounded) {
    // Reject adjacent unbounded quantifiers (e.g. a*a*, .*.*) and high-degree polynomial chains.
    if (state.prevWasUnbounded) return false;
    state.branchTotalUnbounded += 1;
    if (state.branchTotalUnbounded > MAX_TOTAL_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
    state.branchUnbounded += 1;
    if (state.branchUnbounded > MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
    state.prevWasUnbounded = true;
    state.prevUnboundedAtom = atomSpec;
  } else {
    if (quant.finiteChoices > 1) {
      state.branchBacktrackProduct *= quant.finiteChoices;
      if (state.branchBacktrackProduct > MAX_BRANCH_BACKTRACK_PRODUCT) return false;
    }
    if (!quant.isOptional && quant.minCount >= 1) {
      state.prevWasUnbounded = false;
      state.prevUnboundedAtom = null;
    }
  }
  return true;
}

function createGroupState(isLookaround = false): GroupState {
  return {
    hasQuantifier: false,
    hasAlternation: false,
    hasOwnAlternation: false,
    hasLookaround: isLookaround,
    hasOptional: false,
    prevWasUnbounded: false,
    prevUnboundedAtom: null,
    branchUnbounded: 0,
    maxBranchUnbounded: 0,
    branchTotalUnbounded: 0,
    maxBranchTotalUnbounded: 0,
    branchAltGroups: 0,
    maxBranchAltGroups: 0,
    branchBacktrackProduct: 1,
    maxBranchBacktrackProduct: 1,
  };
}

function mergeClosedGroupIntoParent(
  closed: GroupState,
  parent: GroupState,
  quant: QuantifierInfo | null,
): boolean {
  const closedUnbounded = Math.max(closed.maxBranchUnbounded, closed.branchUnbounded);
  const closedTotalUnbounded = Math.max(closed.maxBranchTotalUnbounded, closed.branchTotalUnbounded);
  const closedProduct = Math.max(closed.maxBranchBacktrackProduct, closed.branchBacktrackProduct);
  if (quant?.repeatsMultiple) {
    if (closed.hasQuantifier || closed.hasAlternation || closed.hasLookaround || closed.hasOptional) {
      return false;
    }
    return recordAtomQuantifier(parent, quant);
  }
  if (closed.hasQuantifier) parent.hasQuantifier = true;
  if (closed.hasAlternation) parent.hasAlternation = true;
  const altContribution = (closed.hasOwnAlternation ? 1 : 0)
    + Math.max(closed.maxBranchAltGroups, closed.branchAltGroups);
  if (altContribution > 0) {
    parent.branchAltGroups += altContribution;
    if (parent.branchAltGroups > MAX_ALTERNATION_GROUPS_PER_BRANCH) return false;
  }
  if (closed.hasLookaround) parent.hasLookaround = true;
  if (closed.hasOptional || quant?.isOptional) parent.hasOptional = true;
  const groupMultiplier = closedProduct * (quant && !quant.isUnbounded ? quant.finiteChoices : 1);
  if (groupMultiplier > 1) {
    parent.branchBacktrackProduct *= groupMultiplier;
    if (parent.branchBacktrackProduct > MAX_BRANCH_BACKTRACK_PRODUCT) return false;
  }
  if (closedTotalUnbounded > 0) {
    parent.branchTotalUnbounded += closedTotalUnbounded;
    if (parent.branchTotalUnbounded > MAX_TOTAL_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
  }
  if (closedUnbounded > 0) {
    if (parent.prevWasUnbounded) return false;
    parent.branchUnbounded += closedUnbounded;
    if (parent.branchUnbounded > MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
    parent.prevWasUnbounded = closed.prevWasUnbounded;
    parent.prevUnboundedAtom = null;
  } else if (!quant?.isOptional && !closed.hasOptional) {
    parent.prevWasUnbounded = false;
    parent.prevUnboundedAtom = null;
  }
  return true;
}

/**
 * Returns true if the pattern is within length bounds and free of backreferences,
 * nested multi-repeat quantifiers (star height > 1), adjacent/chained unbounded
 * quantifiers, and quantified alternations or lookarounds that can trigger
 * catastrophic backtracking.
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_SAFE_REGEX_PATTERN_LENGTH) {
    return false;
  }

  const stack: GroupState[] = [createGroupState()];
  let inCharClass = false;
  let charClassStart = -1;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    const current = stack[stack.length - 1];

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inCharClass && ((next >= '1' && next <= '9') || next === 'k')) {
        // Backreferences make NFA matching NP-complete.
        return false;
      }
      i += 2;
      if (!inCharClass) {
        const quant = readQuantifierUpperBound(pattern, i);
        const atomSpec: BoundedAtomSpec | null = next === 'd' ? { kind: 'digit' } : null;
        const literalDelimiter = !/[A-Za-z0-9]/.test(next) ? next : null;
        if (!recordAtomQuantifier(current, quant, atomSpec, literalDelimiter)) return false;
        if (quant) i = quant.nextIndex;
      }
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        const atomSpec = parseCharClassAtomSpec(pattern.slice(charClassStart, i));
        charClassStart = -1;
        const quant = readQuantifierUpperBound(pattern, i + 1);
        if (!recordAtomQuantifier(current, quant, atomSpec)) return false;
        if (quant) {
          i = quant.nextIndex;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      charClassStart = i + 1;
      i += 1;
      continue;
    }

    if (ch === '(') {
      let isLookaround = false;
      if (pattern[i + 1] === '?') {
        const marker = pattern[i + 2];
        const marker2 = pattern[i + 3];
        if (marker === '=' || marker === '!' || (marker === '<' && (marker2 === '=' || marker2 === '!'))) {
          isLookaround = true;
        }
      }
      stack.push(createGroupState(isLookaround));
      i += 1;
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) return false;
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1];
      const quant = readQuantifierUpperBound(pattern, i + 1);
      if (!mergeClosedGroupIntoParent(closed, parent, quant)) return false;
      i = quant ? quant.nextIndex : i + 1;
      continue;
    }

    if (ch === '|') {
      current.hasAlternation = true;
      current.hasOwnAlternation = true;
      current.maxBranchUnbounded = Math.max(current.maxBranchUnbounded, current.branchUnbounded);
      current.branchUnbounded = 0;
      current.maxBranchTotalUnbounded = Math.max(current.maxBranchTotalUnbounded, current.branchTotalUnbounded);
      current.branchTotalUnbounded = 0;
      current.maxBranchAltGroups = Math.max(current.maxBranchAltGroups, current.branchAltGroups);
      current.branchAltGroups = 0;
      current.maxBranchBacktrackProduct = Math.max(current.maxBranchBacktrackProduct, current.branchBacktrackProduct);
      current.branchBacktrackProduct = 1;
      current.prevWasUnbounded = false;
      current.prevUnboundedAtom = null;
      i += 1;
      continue;
    }

    const quant = readQuantifierUpperBound(pattern, i + 1);
    const literalDelimiter = ch !== '.' && ch !== '^' && ch !== '$' ? ch : null;
    if (!recordAtomQuantifier(current, quant, null, literalDelimiter)) return false;
    if (quant) {
      i = quant.nextIndex;
      continue;
    }

    i += 1;
  }

  return !inCharClass && stack.length === 1;
}

export function compileSafeRegex(pattern: string, flags?: string): RegExp | null {
  if (!isSafeRegexPattern(pattern)) return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function testSafeRegex(
  pattern: string,
  value: string,
  flags?: string,
  maxInputLength = MAX_SAFE_REGEX_INPUT_LENGTH,
): boolean | null {
  if (value.length > maxInputLength) return null;
  const compiled = compileSafeRegex(pattern, flags);
  if (!compiled) return null;
  return compiled.test(value);
}
