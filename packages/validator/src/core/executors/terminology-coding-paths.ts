/** Coding children whose names do not expose the FHIR datatype boundary. */
const DATATYPE_CODING_PATHS = [
  /(?:^|\.)useContext\[\d+\]\.code$/,
  /(?:^|\.)signature(?:\[\d+\])?\.type\[\d+\]$/,
  /\.codeFilter\[\d+\]\.code\[\d+\]$/,
  /\.element\[\d+\]\.code\[\d+\]$/,
];

export function isCodingHygienePath(path: string): boolean {
  return /\.coding\[\d+\]$/.test(path)
    || /\.(?:value|answer|pattern|fixed)Coding$/.test(path);
}

export function isDeepCodingPath(path: string): boolean {
  return isCodingHygienePath(path) || DATATYPE_CODING_PATHS.some(pattern => pattern.test(path));
}

export function isMetadataCodingPath(path: string): boolean {
  return /(?:^|\.)meta\.(?:tag|security)\[\d+\]$/.test(path);
}
