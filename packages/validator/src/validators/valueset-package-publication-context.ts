import { createHash } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import type { FhirVersion } from './valueset-package-utils.js';

export type PackageResourceReadObserver = (resource: object, sourcePath: string, bytes: string) => Promise<void>;

export interface PackageResourcePublication {
    sourcePath: string;
    definitionSha256: string;
    packageManifestPath: string;
    packageManifestSha256?: string;
    packageName?: string;
    packageVersion?: string;
    declaredFhirVersions: string[];
    fhirVersion?: FhirVersion;
}

interface StoredPublication extends PackageResourcePublication {
    definitionStatSignature?: string;
    manifestStatSignature?: string;
}

/** Publication evidence follows the actual parsed object, never its business version. */
export class ValueSetPackagePublicationContexts {
    private readonly origins = new WeakMap<object, StoredPublication>();

    readonly observe: PackageResourceReadObserver = async (resource, sourcePath, bytes) => {
        if (!resource || typeof resource !== 'object' || !('resourceType' in resource) || resource.resourceType !== 'ValueSet') return;
        const manifestPath = path.join(path.dirname(sourcePath), 'package.json');
        const publication: StoredPublication = {
            sourcePath, definitionSha256: sha256(bytes),
            packageManifestPath: manifestPath, declaredFhirVersions: [],
            definitionStatSignature: await readStatSignature(sourcePath),
        };
        try {
            const manifestBytes = await fs.readFile(manifestPath, 'utf8');
            publication.packageManifestSha256 = sha256(manifestBytes);
            publication.manifestStatSignature = await readStatSignature(manifestPath);
            const manifest: unknown = JSON.parse(manifestBytes);
            if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
                const fields = manifest as Record<string, unknown>;
                publication.packageName = typeof fields.name === 'string' ? fields.name : undefined;
                publication.packageVersion = typeof fields.version === 'string' ? fields.version : undefined;
                const declarations = [fields.fhirVersions, fields['fhir-version-list']].filter(value => value !== undefined);
                if (!declarations.some(value => !Array.isArray(value) || value.some(entry => typeof entry !== 'string'))) {
                    publication.declaredFhirVersions = declarations.flat() as string[];
                    const versions = new Set(publication.declaredFhirVersions.map(publicationVersion));
                    if (!versions.has(undefined) && versions.size === 1) publication.fhirVersion = [...versions][0];
                }
            }
        } catch { /* Absent or malformed source metadata cannot attest a publication. */ }
        this.origins.set(resource, publication);
    };

    async get(resource: object): Promise<PackageResourcePublication | undefined> {
        const origin = this.origins.get(resource);
        if (!origin) return undefined;
        const { definitionStatSignature, manifestStatSignature, ...publicOrigin } = origin;
        const publication: PackageResourcePublication = { ...publicOrigin, declaredFhirVersions: [...origin.declaredFhirVersions] };
        const [definitionCurrent, manifestCurrent] = await Promise.all([
            matchesEpochFile(origin.sourcePath, origin.definitionSha256, definitionStatSignature),
            matchesEpochFile(origin.packageManifestPath, origin.packageManifestSha256, manifestStatSignature),
        ]);
        if (!definitionCurrent || !manifestCurrent) publication.fhirVersion = undefined;
        return publication;
    }
}

function formatStatSignature(stat: BigIntStats): string {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function readStatSignature(filePath: string): Promise<string | undefined> {
    try {
        const stat = await fs.stat(filePath, { bigint: true });
        return stat.isFile() ? formatStatSignature(stat) : undefined;
    } catch {
        return undefined;
    }
}

async function matchesEpochFile(
    filePath: string,
    expectedSha256: string | undefined,
    expectedStatSignature: string | undefined,
): Promise<boolean> {
    if (!expectedSha256) return false;
    try {
        if (expectedStatSignature) {
            const stat = await fs.stat(filePath, { bigint: true });
            // Skip re-reading/hashing unmodified files outside the 1s racy-clean filesystem window.
            if (stat.isFile() && formatStatSignature(stat) === expectedStatSignature && Date.now() - Number(stat.mtimeMs) > 1_000) {
                return true;
            }
        }
        return sha256(await fs.readFile(filePath, 'utf8')) === expectedSha256;
    } catch {
        return false;
    }
}

function sha256(bytes: string): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function publicationVersion(version: string): FhirVersion | undefined {
    if (/^4\.(?:0|3)\.\d+(?:[-+].+)?$/.test(version)) return 'R4';
    if (/^5\.0\.\d+(?:[-+].+)?$/.test(version)) return 'R5';
    if (/^6\.0\.\d+(?:[-+].+)?$/.test(version)) return 'R6';
    return undefined;
}
