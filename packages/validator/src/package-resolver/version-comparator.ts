import type { VersionAlgorithm } from './types.js';

const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?(?:\+[a-zA-Z0-9.-]+)?$/;
const INTEGER_REGEX = /^\d{6,}$/;
const DIGITS_REGEX = /^\d+$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const ALGORITHM_PRECEDENCE: Record<VersionAlgorithm, number> = {
  alphabetic: 0,
  integer: 1,
  date: 2,
  semver: 3,
};

export function detectVersionAlgorithm(version: string): VersionAlgorithm {
  if (SEMVER_REGEX.test(version)) return 'semver';
  if (INTEGER_REGEX.test(version)) return 'integer';
  if (DATE_REGEX.test(version)) return 'date';
  return 'alphabetic';
}

export function compareVersions(a: string, b: string, algorithm?: VersionAlgorithm): number {
  if (a === b) return 0;

  if (!algorithm) {
    const algoA = detectVersionAlgorithm(a);
    const algoB = detectVersionAlgorithm(b);
    if (algoA !== algoB) {
      return ALGORITHM_PRECEDENCE[algoA] - ALGORITHM_PRECEDENCE[algoB];
    }
    return compareWithAlgorithm(a, b, algoA);
  }

  return compareWithAlgorithm(a, b, algorithm);
}

function compareWithAlgorithm(a: string, b: string, algo: VersionAlgorithm): number {
  switch (algo) {
    case 'semver':
      return compareSemver(a, b);
    case 'integer':
      return compareInteger(a, b);
    case 'date':
      return compareDate(a, b);
    case 'alphabetic':
      return a.localeCompare(b);
  }
}

function compareInteger(a: string, b: string): number {
  const validA = DIGITS_REGEX.test(a);
  const validB = DIGITS_REGEX.test(b);
  if (!validA && !validB) return a.localeCompare(b);
  if (validA !== validB) return validA ? 1 : -1;
  const diff = BigInt(a) - BigInt(b);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function compareDate(a: string, b: string): number {
  const timeA = DATE_REGEX.test(a) ? Date.parse(`${a}T00:00:00Z`) : Number.NaN;
  const timeB = DATE_REGEX.test(b) ? Date.parse(`${b}T00:00:00Z`) : Number.NaN;
  const validA = Number.isFinite(timeA);
  const validB = Number.isFinite(timeB);
  if (!validA && !validB) return a.localeCompare(b);
  if (validA !== validB) return validA ? 1 : -1;
  return timeA - timeB;
}

function compareSemver(a: string, b: string): number {
  const matchA = a.match(SEMVER_REGEX);
  const matchB = b.match(SEMVER_REGEX);

  if (!matchA && !matchB) return a.localeCompare(b);
  if (Boolean(matchA) !== Boolean(matchB)) return matchA ? 1 : -1;
  if (!matchA || !matchB) return 0;

  const major = Number(matchA[1]) - Number(matchB[1]);
  if (major !== 0) return major;

  const minor = Number(matchA[2]) - Number(matchB[2]);
  if (minor !== 0) return minor;

  const patch = Number(matchA[3]) - Number(matchB[3]);
  if (patch !== 0) return patch;

  // Pre-release: absent > present (4.0.1 > 4.0.1-alpha)
  if (!matchA[4] && matchB[4]) return 1;
  if (matchA[4] && !matchB[4]) return -1;
  if (matchA[4] && matchB[4]) return comparePrerelease(matchA[4], matchB[4]);

  return 0;
}

function comparePrerelease(a: string, b: string): number {
  const left = a.split('.');
  const right = b.split('.');
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const normalizedLeft = leftPart.replace(/^0+(?=\d)/, '');
      const normalizedRight = rightPart.replace(/^0+(?=\d)/, '');
      if (normalizedLeft.length !== normalizedRight.length) {
        return normalizedLeft.length - normalizedRight.length;
      }
      return normalizedLeft.localeCompare(normalizedRight);
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

export function selectHighestVersion(versions: string[]): string | undefined {
  if (versions.length === 0) return undefined;
  if (versions.length === 1) return versions[0];

  return [...versions].sort((a, b) => compareVersions(b, a))[0];
}
