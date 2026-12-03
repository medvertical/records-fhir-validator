// Factory functions building MII 2026 / EHDS 2026 engine preset settings.

import type { EngineValidationSettings } from '../settings.js';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 } from './base-settings.js';
import {
  type Mii2026ValidationSettingsOverrides,
  MII_2026_PACKAGE_SET,
  MII_2026_PACKAGE_VERSIONS,
  HL7_EU_EHDS_2026_PACKAGE_SET,
  HL7_EU_EHDS_2026_PACKAGE_VERSIONS,
} from './ig-packages.js';

/**
 * Create an R4 engine validation settings object for the MII 2026 package set.
 */
export function createMii2026ValidationSettings(
  overrides: Mii2026ValidationSettingsOverrides = {}
): EngineValidationSettings {
  const settings = structuredClone(DEFAULT_ENGINE_VALIDATION_SETTINGS_R4);
  const approvedPackages = new Set([
    ...(settings.packageDownload?.approvedPackages ?? []),
    ...MII_2026_PACKAGE_SET.map(({ id }) => id)
  ]);

  settings.packageDownload = {
    versionPolicy: settings.packageDownload?.versionPolicy ?? 'prefer-stable',
    pinnedVersions: {
      ...(settings.packageDownload?.pinnedVersions ?? {}),
      ...MII_2026_PACKAGE_VERSIONS
    },
    approvedPackages: Array.from(approvedPackages),
    requireApproval: settings.packageDownload?.requireApproval ?? false,
    autoDownload: settings.packageDownload?.autoDownload ?? true
  };

  settings.profileSources = {
    simplifier: true,
    packageRegistry: true
  };

  settings.mii = {
    preset: 'mii-2026',
    terminologyMode: 'mii-local-blaze',
    maxOntoserverRequestsPerRun: 250,
    allowHighVolumeOntoserver: false
  };

  return {
    ...settings,
    ...overrides,
    mii: {
      ...settings.mii,
      ...overrides.mii
    },
    packageDownload: {
      ...settings.packageDownload,
      ...overrides.packageDownload,
      pinnedVersions: {
        ...settings.packageDownload.pinnedVersions,
        ...overrides.packageDownload?.pinnedVersions
      },
      approvedPackages: overrides.packageDownload?.approvedPackages ?? settings.packageDownload.approvedPackages
    },
    profileSources: {
      ...settings.profileSources,
      ...overrides.profileSources
    },
  };
}

/**
 * Create an R4 engine validation settings object for EHDS-oriented conformance checks.
 */
export function createEhds2026ValidationSettings(
  overrides: Mii2026ValidationSettingsOverrides = {}
): EngineValidationSettings {
  const settings = structuredClone(DEFAULT_ENGINE_VALIDATION_SETTINGS_R4);
  const approvedPackages = new Set([
    ...(settings.packageDownload?.approvedPackages ?? []),
    ...HL7_EU_EHDS_2026_PACKAGE_SET.map(({ id }) => id)
  ]);

  settings.packageDownload = {
    versionPolicy: settings.packageDownload?.versionPolicy ?? 'prefer-stable',
    pinnedVersions: {
      ...(settings.packageDownload?.pinnedVersions ?? {}),
      ...HL7_EU_EHDS_2026_PACKAGE_VERSIONS
    },
    approvedPackages: Array.from(approvedPackages),
    requireApproval: settings.packageDownload?.requireApproval ?? false,
    autoDownload: settings.packageDownload?.autoDownload ?? true
  };

  return {
    ...settings,
    ...overrides,
    mii: overrides.mii ? {
      preset: 'ehds-2026',
      terminologyMode: 'mii-local-blaze',
      ...overrides.mii,
    } : undefined,
    packageDownload: {
      ...settings.packageDownload,
      ...overrides.packageDownload,
      pinnedVersions: {
        ...settings.packageDownload.pinnedVersions,
        ...overrides.packageDownload?.pinnedVersions
      },
      approvedPackages: overrides.packageDownload?.approvedPackages ?? settings.packageDownload.approvedPackages
    },
    profileSources: {
      simplifier: overrides.profileSources?.simplifier ?? settings.profileSources?.simplifier ?? true,
      packageRegistry: overrides.profileSources?.packageRegistry ?? settings.profileSources?.packageRegistry ?? true
    },
  };
}
