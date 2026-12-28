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
// Upper bound for repetitions on a single-atom disjoint alternation group
// (e.g. `([0-9]|[A-Z]){2}` / `([0-9]|[A-Z]){3}` in GKV-SV TA7 Dateiname).
const MAX_BOUNDED_DISJOINT_ALT_REPEAT = 16;

type BoundedAtomSpec =
  | { kind: 'negated-excluded'; chars: Set<string> }
  | { kind: 'digit' }
  | { kind: 'whitespace' }
  | { kind: 'word' }
  | { kind: 'chars'; chars: Set<string> };

interface GroupState {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasOwnAlternation: boolean;
  hasLookaround: boolean;
  hasOptional: boolean;
  prevWasWildcardUnbounded: boolean;
  unsealedWildcards: number;
  activeDisjointAtoms: BoundedAtomSpec[];
  maxBranchUnbounded: number;
  branchTotalUnbounded: number;
  maxBranchTotalUnbounded: number;
  branchAltGroups: number;
  maxBranchAltGroups: number;
  branchBacktrackProduct: number;
  maxBranchBacktrackProduct: number;
  branchFirstResolved: boolean;
  branchFirstAtom: BoundedAtomSpec | null;
  branchCanMatchEmpty: boolean;
  completedBranchFirstAtoms: Array<BoundedAtomSpec | null>;
  anyBranchCanMatchEmpty: boolean;
  branchAtomCount: number;
  branchHasNonSingleAtom: boolean;
  anyBranchNonSingleAtom: boolean;
}

interface QuantifierInfo {
  nextIndex: number;
  repeatsMultiple: boolean;
  isOptional: boolean;
  isUnbounded: boolean;
  minCount: number;
  maxCount: number;
  finiteChoices: number;
}

const ASCII_WHITESPACE = [' ', '\t', '\n', '\r', '\f', '\v'];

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
        if (esc === 'd') {
          for (let c = 48; c <= 57; c += 1) excluded.add(String.fromCharCode(c));
          continue;
        }
        if (esc === 's') {
          for (const ws of ASCII_WHITESPACE) excluded.add(ws);
          continue;
        }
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
  return matched.size > 0 ? { kind: 'chars', chars: matched } : null;
}

function atomCanMatchChar(atom: BoundedAtomSpec, ch: string): boolean {
  switch (atom.kind) {
    case 'digit':
      return ch >= '0' && ch <= '9';
    case 'whitespace':
      return /\s/u.test(ch);
    case 'word':
      return /^[A-Za-z0-9_]$/u.test(ch);
    case 'chars':
      return atom.chars.has(ch);
    case 'negated-excluded':
      return !atom.chars.has(ch);
  }
}

function areAtomsDisjoint(left: BoundedAtomSpec, right: BoundedAtomSpec): boolean {
  if (left.kind === 'chars') {
    for (const ch of left.chars) {
      if (atomCanMatchChar(right, ch.toLowerCase()) || atomCanMatchChar(right, ch.toUpperCase())) {
        return false;
      }
    }
    return true;
  }
  if (right.kind === 'chars') {
    return areAtomsDisjoint(right, left);
  }
  if ((left.kind === 'digit' || left.kind === 'word') && right.kind === 'whitespace') return true;
  if (left.kind === 'whitespace' && (right.kind === 'digit' || right.kind === 'word')) return true;
  if (left.kind === 'negated-excluded' && right.kind === 'digit') {
    for (let c = 48; c <= 57; c += 1) {
      if (!left.chars.has(String.fromCharCode(c))) return false;
    }
    return true;
  }
  if (right.kind === 'negated-excluded' && left.kind === 'digit') {
    return areAtomsDisjoint(right, left);
  }
  return false;
}

function currentBranchUnboundedCount(state: GroupState): number {
  return state.unsealedWildcards + (state.activeDisjointAtoms.length > 0 ? 1 : 0);
}

function recordBranchLeadingAtom(
  state: GroupState,
  atomSpec: BoundedAtomSpec | null,
  isMandatory: boolean,
  isAnchor = false,
): void {
  if (isAnchor) return;
  if (!state.branchFirstResolved) {
    state.branchFirstAtom = isMandatory ? atomSpec : null;
    state.branchFirstResolved = true;
  }
  if (isMandatory) {
    state.branchCanMatchEmpty = false;
  }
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
      maxCount: Number.POSITIVE_INFINITY,
      finiteChoices: 1,
    };
  }
  if (ch === '?') {
    const next = pattern[index + 1] === '?' ? index + 2 : index + 1;
    return { nextIndex: next, repeatsMultiple: false, isOptional: true, isUnbounded: false, minCount: 0, maxCount: 1, finiteChoices: 2 };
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
      maxCount: max,
      finiteChoices: isUnbounded ? 1 : span + 1,
    };
  }
  return null;
}

function recordAtomQuantifier(
  state: GroupState,
  quant: QuantifierInfo | null,
  atomSpec: BoundedAtomSpec | null = null,
  options: { isAnchor?: boolean } = {},
): boolean {
  const isAnchor = options.isAnchor === true;
  if (isAnchor || quant !== null || atomSpec === null) {
    state.branchHasNonSingleAtom = true;
  } else {
    state.branchAtomCount += 1;
    if (state.branchAtomCount > 1) state.branchHasNonSingleAtom = true;
  }
  const isMandatory = !isAnchor && (!quant || quant.minCount >= 1);
  recordBranchLeadingAtom(state, atomSpec, isMandatory, isAnchor);

  const isMandatoryBounded = !isAnchor && (!quant || (!quant.isUnbounded && quant.minCount >= 1));
  if (isMandatoryBounded && state.activeDisjointAtoms.length > 0) {
    if (atomSpec !== null && state.activeDisjointAtoms.every(prev => areAtomsDisjoint(prev, atomSpec))) {
      // A mandatory token disjoint from all active unsealed character classes seals
      // the boundary (e.g. `[^@\s]+@`, `[0-9]+\.`, or `\d+\s*[-–]`).
      state.activeDisjointAtoms = [];
    } else {
      // A mandatory non-disjoint separator (e.g. `\.` in `[^@\s]+\.[^@\s]+`) prevents
      // immediate adjacency while preserving the unsealed backtracking count.
      state.unsealedWildcards += 1;
      state.activeDisjointAtoms = [];
      if (currentBranchUnboundedCount(state) > MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
    }
  }

  if (!quant) {
    if (!isAnchor) state.prevWasWildcardUnbounded = false;
    return true;
  }
  if (quant.repeatsMultiple) state.hasQuantifier = true;
  else if (quant.isOptional) state.hasOptional = true;

  if (quant.isUnbounded) {
    // Reject any unbounded quantifier immediately following a wildcard `.*` / `.+`
    // (e.g. `.*.*`, `.*a*`, `.*\d+`), which creates O(N^2)/O(N^3) prefix-split loops.
    if (state.prevWasWildcardUnbounded) return false;
    state.branchTotalUnbounded += 1;
    if (state.branchTotalUnbounded > MAX_TOTAL_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;

    if (atomSpec === null) {
      if (state.activeDisjointAtoms.length > 0) return false;
      state.unsealedWildcards += 1;
      if (currentBranchUnboundedCount(state) > MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
      state.prevWasWildcardUnbounded = true;
    } else {
      if (!state.activeDisjointAtoms.every(prev => areAtomsDisjoint(prev, atomSpec))) {
        return false;
      }
      // A mandatory disjoint unbounded class (e.g. `\d+` after `\s*`) seals earlier
      // optional disjoint classes so a later `\s*` after `\d+` cannot bridge across `\d+`.
      if (quant.minCount >= 1) {
        state.activeDisjointAtoms = [atomSpec];
      } else {
        state.activeDisjointAtoms.push(atomSpec);
      }
      if (currentBranchUnboundedCount(state) > MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
      state.prevWasWildcardUnbounded = false;
    }
  } else {
    if (quant.finiteChoices > 1) {
      state.branchBacktrackProduct *= quant.finiteChoices;
      if (state.branchBacktrackProduct > MAX_BRANCH_BACKTRACK_PRODUCT) return false;
    }
    if (!quant.isOptional && quant.minCount >= 1) {
      state.prevWasWildcardUnbounded = false;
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
    prevWasWildcardUnbounded: false,
    unsealedWildcards: 0,
    activeDisjointAtoms: [],
    maxBranchUnbounded: 0,
    branchTotalUnbounded: 0,
    maxBranchTotalUnbounded: 0,
    branchAltGroups: 0,
    maxBranchAltGroups: 0,
    branchBacktrackProduct: 1,
    maxBranchBacktrackProduct: 1,
    branchFirstResolved: false,
    branchFirstAtom: null,
    branchCanMatchEmpty: true,
    completedBranchFirstAtoms: [],
    anyBranchCanMatchEmpty: false,
    branchAtomCount: 0,
    branchHasNonSingleAtom: false,
    anyBranchNonSingleAtom: false,
  };
}

function summarizeClosedGroupAlternation(closed: GroupState): {
  canMatchEmpty: boolean;
  isDeterministicAlternation: boolean;
  isSingleAtomDisjointAlternation: boolean;
  groupFirstAtom: BoundedAtomSpec | null;
} {
  const canMatchEmpty = closed.anyBranchCanMatchEmpty || closed.branchCanMatchEmpty;
  const branchAtoms = [...closed.completedBranchFirstAtoms, closed.branchFirstResolved ? closed.branchFirstAtom : null];
  if (!closed.hasOwnAlternation) {
    return {
      canMatchEmpty,
      isDeterministicAlternation: false,
      isSingleAtomDisjointAlternation: false,
      groupFirstAtom: canMatchEmpty ? null : branchAtoms[0] ?? null,
    };
  }
  if (canMatchEmpty || branchAtoms.some(atom => atom === null)) {
    return {
      canMatchEmpty,
      isDeterministicAlternation: false,
      isSingleAtomDisjointAlternation: false,
      groupFirstAtom: null,
    };
  }
  const concrete = branchAtoms as BoundedAtomSpec[];
  for (let a = 0; a < concrete.length; a += 1) {
    for (let b = a + 1; b < concrete.length; b += 1) {
      if (!areAtomsDisjoint(concrete[a], concrete[b])) {
        return {
          canMatchEmpty,
          isDeterministicAlternation: false,
          isSingleAtomDisjointAlternation: false,
          groupFirstAtom: null,
        };
      }
    }
  }
  let unionChars: Set<string> | null = new Set<string>();
  for (const atom of concrete) {
    if (atom.kind !== 'chars') {
      unionChars = null;
      break;
    }
    for (const ch of atom.chars) unionChars.add(ch);
  }
  const isSingleAtomDisjointAlternation = !closed.anyBranchNonSingleAtom
    && !closed.branchHasNonSingleAtom
    && closed.branchAtomCount === 1
    && !closed.hasQuantifier
    && !closed.hasOptional
    && !closed.hasLookaround;
  return {
    canMatchEmpty,
    isDeterministicAlternation: true,
    isSingleAtomDisjointAlternation,
    groupFirstAtom: unionChars && unionChars.size > 0 ? { kind: 'chars', chars: unionChars } : null,
  };
}

function mergeClosedGroupIntoParent(
  closed: GroupState,
  parent: GroupState,
  quant: QuantifierInfo | null,
): boolean {
  const summary = summarizeClosedGroupAlternation(closed);
  const closedUnbounded = Math.max(closed.maxBranchUnbounded, currentBranchUnboundedCount(closed));
  const closedTotalUnbounded = Math.max(closed.maxBranchTotalUnbounded, closed.branchTotalUnbounded);
  const closedProduct = Math.max(closed.maxBranchBacktrackProduct, closed.branchBacktrackProduct);
  // A nested group never counts as a bare single-atom branch inside an outer alternation.
  parent.branchHasNonSingleAtom = true;
  if (quant?.repeatsMultiple) {
    const allowedBoundedDisjointAlt = summary.isSingleAtomDisjointAlternation
      && !quant.isUnbounded
      && quant.maxCount <= MAX_BOUNDED_DISJOINT_ALT_REPEAT;
    if (
      closed.hasQuantifier
      || (closed.hasAlternation && !allowedBoundedDisjointAlt)
      || closed.hasLookaround
      || closed.hasOptional
      || summary.canMatchEmpty
    ) {
      return false;
    }
    return recordAtomQuantifier(parent, quant, summary.groupFirstAtom);
  }

  const groupIsMandatory = !summary.canMatchEmpty && (!quant || quant.minCount >= 1);
  recordBranchLeadingAtom(parent, summary.groupFirstAtom, groupIsMandatory);

  if (
    groupIsMandatory
    && closedUnbounded === 0
    && summary.groupFirstAtom !== null
    && parent.activeDisjointAtoms.length > 0
    && parent.activeDisjointAtoms.every(prev => areAtomsDisjoint(prev, summary.groupFirstAtom!))
  ) {
    parent.activeDisjointAtoms = [];
  }

  if (closed.hasQuantifier) parent.hasQuantifier = true;
  if (closed.hasAlternation) parent.hasAlternation = true;
  const ownAltPenalty = closed.hasOwnAlternation && !summary.isDeterministicAlternation ? 1 : 0;
  const altContribution = ownAltPenalty + Math.max(closed.maxBranchAltGroups, closed.branchAltGroups);
  if (altContribution > 0) {
    parent.branchAltGroups += altContribution;
    if (parent.branchAltGroups > MAX_ALTERNATION_GROUPS_PER_BRANCH) return false;
  }
  if (closed.hasLookaround) parent.hasLookaround = true;
  if (closed.hasOptional || summary.canMatchEmpty || quant?.isOptional) parent.hasOptional = true;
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
    if (parent.prevWasWildcardUnbounded || parent.activeDisjointAtoms.length > 0) return false;
    parent.unsealedWildcards += closedUnbounded;
    if (currentBranchUnboundedCount(parent) > MAX_UNBOUNDED_QUANTIFIERS_PER_BRANCH) return false;
    parent.prevWasWildcardUnbounded = closed.prevWasWildcardUnbounded || closed.activeDisjointAtoms.length > 0;
  } else if (groupIsMandatory) {
    parent.prevWasWildcardUnbounded = false;
  }
  return true;
}

function escapeAtomSpec(esc: string): BoundedAtomSpec | null {
  if (esc === 'd') return { kind: 'digit' };
  if (esc === 's') return { kind: 'whitespace' };
  if (esc === 'w') return { kind: 'word' };
  if (!/[A-Za-z0-9]/.test(esc)) return { kind: 'chars', chars: new Set([esc]) };
  return null;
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
        const atomSpec = escapeAtomSpec(next);
        const isAnchor = next === 'b' || next === 'B';
        if (!recordAtomQuantifier(current, quant, atomSpec, { isAnchor })) return false;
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
      let headerSkip = 1;
      if (pattern[i + 1] === '?') {
        const marker = pattern[i + 2];
        const marker2 = pattern[i + 3];
        if (marker === ':') {
          headerSkip = 3;
        } else if (marker === '=' || marker === '!') {
          isLookaround = true;
          headerSkip = 3;
        } else if (marker === '<' && (marker2 === '=' || marker2 === '!')) {
          isLookaround = true;
          headerSkip = 4;
        }
      }
      stack.push(createGroupState(isLookaround));
      i += headerSkip;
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
      current.maxBranchUnbounded = Math.max(current.maxBranchUnbounded, currentBranchUnboundedCount(current));
      current.unsealedWildcards = 0;
      current.activeDisjointAtoms = [];
      current.maxBranchTotalUnbounded = Math.max(current.maxBranchTotalUnbounded, current.branchTotalUnbounded);
      current.branchTotalUnbounded = 0;
      current.maxBranchAltGroups = Math.max(current.maxBranchAltGroups, current.branchAltGroups);
      current.branchAltGroups = 0;
      current.maxBranchBacktrackProduct = Math.max(current.maxBranchBacktrackProduct, current.branchBacktrackProduct);
      current.branchBacktrackProduct = 1;
      current.prevWasWildcardUnbounded = false;
      current.completedBranchFirstAtoms.push(current.branchFirstResolved ? current.branchFirstAtom : null);
      if (current.branchCanMatchEmpty) current.anyBranchCanMatchEmpty = true;
      if (current.branchAtomCount !== 1 || current.branchHasNonSingleAtom) {
        current.anyBranchNonSingleAtom = true;
      }
      current.branchFirstResolved = false;
      current.branchFirstAtom = null;
      current.branchCanMatchEmpty = true;
      current.branchAtomCount = 0;
      current.branchHasNonSingleAtom = false;
      i += 1;
      continue;
    }

    const quant = readQuantifierUpperBound(pattern, i + 1);
    const isAnchor = ch === '^' || ch === '$';
    const atomSpec: BoundedAtomSpec | null = ch !== '.' && !isAnchor ? { kind: 'chars', chars: new Set([ch]) } : null;
    if (!recordAtomQuantifier(current, quant, atomSpec, { isAnchor })) return false;
    if (quant) {
      i = quant.nextIndex;
      continue;
    }

    i += 1;
  }

  return !inCharClass && stack.length === 1;
}

function hasTopLevelAlternationOrUnsafeConstructs(pattern: string): boolean {
  let inCharClass = false;
  let parenDepth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return true;
      if (!inCharClass && ((next >= '1' && next <= '9') || next === 'k')) return true;
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] === '?' && (pattern[i + 2] === '=' || pattern[i + 2] === '!' || pattern[i + 2] === '<')) {
        return true;
      }
      parenDepth += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth <= 0) return true;
      parenDepth -= 1;
      continue;
    }
    if (ch === '|' && parenDepth === 0) return true;
  }
  return inCharClass || parenDepth !== 0;
}

function isUnescapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && text[k] === '\\'; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function leadingConcreteAtom(fragment: string): BoundedAtomSpec | null {
  if (fragment.length === 0) return null;
  const first = fragment[0];
  if (first === '\\') {
    return fragment.length >= 2 ? escapeAtomSpec(fragment[1]) : null;
  }
  if (first === '[') {
    for (let i = 1; i < fragment.length; i += 1) {
      if (fragment[i] === '\\') {
        i += 1;
        continue;
      }
      if (fragment[i] === ']') {
        return parseCharClassAtomSpec(fragment.slice(1, i));
      }
    }
    return null;
  }
  if ('.^$()[]|*+?{'.includes(first)) return null;
  return { kind: 'chars', chars: new Set([first]) };
}

/**
 * Normalizes boolean substring-match patterns of the form `(?:^)?.*\d+R(?:.*$?)?`
 * (such as ISiK 6 `DosageWarnungViererschemaInText`) into equivalent linear-time
 * `(?:^|\D)\d+R` when `R` begins with a non-digit atom and the rewritten pattern
 * passes `isSafeRegexPattern`. Under substring `.test()`, any match of `\d+R`
 * extends leftward to the maximal contiguous digit run preceded by `^` or `\D`.
 */
export function normalizeSubstringMatchRegex(
  pattern: string,
  options: { dotAll?: boolean } = {},
): string {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_SAFE_REGEX_PATTERN_LENGTH) {
    return pattern;
  }
  if (isSafeRegexPattern(pattern)) return pattern;
  if (hasTopLevelAlternationOrUnsafeConstructs(pattern)) return pattern;

  const dotAll = options.dotAll === true;
  const prefixRe = dotAll
    ? /^(?:\^)?\.\*(\\d\+|\[0-9\]\+)(?!\?)/
    : /^\.\*(\\d\+|\[0-9\]\+)(?!\?)/;
  const prefixMatch = prefixRe.exec(pattern);
  if (!prefixMatch) return pattern;

  let remainder = pattern.slice(prefixMatch[0].length);
  const tailLen = dotAll && remainder.endsWith('.*$')
    ? 3
    : remainder.endsWith('.*')
      ? 2
      : 0;
  if (tailLen > 0 && isUnescapedAt(remainder, remainder.length - tailLen)) {
    remainder = remainder.slice(0, remainder.length - tailLen);
  }
  const nextAtom = leadingConcreteAtom(remainder);
  if (!nextAtom || !areAtomsDisjoint({ kind: 'digit' }, nextAtom)) {
    return pattern;
  }

  const rewritten = `(?:^|\\D)${prefixMatch[1]}${remainder}`;
  return isSafeRegexPattern(rewritten) ? rewritten : pattern;
}

export function compileSafeRegex(pattern: string, flags?: string): RegExp | null {
  const dotAll = typeof flags === 'string' && flags.includes('s') && !flags.includes('m');
  const effectivePattern = isSafeRegexPattern(pattern)
    ? pattern
    : normalizeSubstringMatchRegex(pattern, { dotAll });
  if (!isSafeRegexPattern(effectivePattern)) return null;
  try {
    return new RegExp(effectivePattern, flags);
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
