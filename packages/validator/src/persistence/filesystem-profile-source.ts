import { loadFromLocalCache } from '../core/sd-loader-filesystem.js';
import { PackageProfileIndexCache } from '../core/sd-loader-package-scanner.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { ProfileSource } from './index.js';

export interface FilesystemProfileSourceOptions {
    /**
     * One or more directories that hold IG-package subdirectories
     * (each subdir is itself a `<package-name>#<version>/` folder
     * containing `.json` StructureDefinitions, optionally nested under
     * a `package/` subdir). The bundled-profile directory is the
     * canonical example; `~/.fhir/packages` is the other.
     */
    packageDirs: string[];
    packageVersionPins?: Record<string, string>;
}

export function createFilesystemProfileSource(
    options: FilesystemProfileSourceOptions,
): ProfileSource {
    const { packageDirs } = options;
    const packageVersionPins = { ...options.packageVersionPins };
    const packageProfileIndexCache = new PackageProfileIndexCache();

    return {
        packageDirectories: [...packageDirs],

        async findByUrl(
            url: string,
            fhirVersion?: 'R4' | 'R5' | 'R6',
        ): Promise<StructureDefinition | null> {
            return loadFromLocalCache(
                url,
                packageDirs,
                fhirVersion ?? 'R4',
                packageVersionPins,
                packageProfileIndexCache,
            );
        },
    };
}
