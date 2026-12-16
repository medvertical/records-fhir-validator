import type { ValidationIssue } from '@records-fhir/validation-types';
import { hasAuthoritativeDisplayMismatch } from '../../validators/valueset-display-evidence.js';
import { isRejectedCodeSystemDisplayResult, isVerifiedCodeSystemResult } from '../../validators/code-system-validation-evidence.js';
import type { CodeSystemValidationResult } from '../../validators/terminology-api-types.js';
import type { TerminologyLocalCodeSystemValidationPort, TerminologyValidationPort } from './terminology-validation-port.js';
import { canDelegateCodeValidation } from '../../validators/valueset-delegation-policy.js';
import { hasTerminologyServer, isTerminologyServerEligible } from '../../validators/valueset-server-routing.js';
import { isImportedNamedCodeRejection } from '../../validators/imported-terminology-inventory.js';
import { isExternalCodeSystem } from '../../validators/valueset-types.js';

type CodeSystemArguments = Parameters<TerminologyValidationPort['validateCodeInCodeSystem']>;
type LocalCodeSystemArguments = Parameters<TerminologyValidationPort['validateCodeInLocalCodeSystemOnly']>;
type LocalPort = TerminologyLocalCodeSystemValidationPort;
interface InvocationEvidence {
  actualLocal: LocalPort['validateCodeInLocalCodeSystemOnly'];
  actualLocalWithLanguage?: LocalPort['validateCodeInLocalCodeSystemWithLanguage'];
  requestCodeSystem: (...arguments_: CodeSystemArguments) => Promise<CodeSystemValidationResult | null>;
  attempted: Set<string>;
  exact: Map<string, CodeSystemValidationResult>;
  displayExact: Map<string, CodeSystemValidationResult>;
}
const invocationEvidence = new WeakMap<object, InvocationEvidence>();

export type TerminologyDisplayReconciler = (issues: ValidationIssue[]) => ValidationIssue[];

function exactKey(arguments_: CodeSystemArguments): string | undefined {
  const [code, system, display, fhirVersion, version, language] = arguments_;
  if (arguments_.length > 6 || !code || !system || typeof code !== 'string' || typeof system !== 'string'
    || [display, version, language].some(value => value !== undefined && typeof value !== 'string')
    || (fhirVersion !== undefined && !['R4', 'R5', 'R6'].includes(fhirVersion))) return undefined;
  return JSON.stringify([code, system, display, fhirVersion, version, language]);
}

/** One validation run owns the coding evidence; no result crosses its source scope. */
export function createTerminologyEvidencePort(port: TerminologyValidationPort): TerminologyValidationPort {
  const verified = new Map<string, CodeSystemValidationResult>();
  const attempted = new Set<string>();
  const exact = new Map<string, CodeSystemValidationResult>();
  const displayExact = new Map<string, CodeSystemValidationResult>();
  const key = (arguments_: CodeSystemArguments | LocalCodeSystemArguments) => JSON.stringify(arguments_);
  const actualLocal = invocationEvidence.get(port)?.actualLocal
    ?? ((...arguments_: LocalCodeSystemArguments) => port.validateCodeInLocalCodeSystemOnly(...arguments_));
  const actualLocalWithLanguage = invocationEvidence.get(port)?.actualLocalWithLanguage
    ?? port.validateCodeInLocalCodeSystemWithLanguage?.bind(port);
  const validateCodeInCodeSystem = async (...arguments_: CodeSystemArguments) => {
    const result = await port.validateCodeInCodeSystem(...arguments_);
    const exactQuery = exactKey(arguments_);
    if (exactQuery !== undefined) attempted.add(exactQuery);
    if (isVerifiedCodeSystemResult(result)) {
      verified.set(key(arguments_), result);
      if (exactQuery !== undefined) exact.set(exactQuery, result);
    }
    if (isVerifiedCodeSystemResult(result) || isRejectedCodeSystemDisplayResult(result)) {
      if (exactQuery !== undefined) displayExact.set(exactQuery, result);
    }
    return result;
  };
  const validateCodeInLocalCodeSystemOnly = async (...arguments_: LocalCodeSystemArguments) => {
    const result = await port.validateCodeInLocalCodeSystemOnly(...arguments_);
    return result ?? verified.get(key(arguments_)) ?? null;
  };

  // Host ports can be classes with private fields. Other methods must retain
  // their original receiver rather than being called on the run wrapper.
  const wrapper = new Proxy(port, {
    get(target, property) {
      if (property === 'validateCodeInCodeSystem') return validateCodeInCodeSystem;
      if (property === 'validateCodeInLocalCodeSystemOnly') return validateCodeInLocalCodeSystemOnly;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const requestCodeSystem = async (...arguments_: CodeSystemArguments) => {
    const config = port.getResolutionConfig();
    const [, system, , fhirVersion] = arguments_;
    if (!canDelegateCodeValidation(config)) return null;
    const preferred = (config.servers ?? []).some(server =>
      isTerminologyServerEligible(server, fhirVersion) && server.preferredSystems?.includes(system));
    if (!preferred && !(isExternalCodeSystem(system) && hasTerminologyServer(config, undefined, fhirVersion))) return null;
    return validateCodeInCodeSystem(...arguments_);
  };
  invocationEvidence.set(wrapper, { actualLocal, actualLocalWithLanguage, requestCodeSystem, attempted, exact, displayExact });
  return wrapper;
}

/** Deep scanning may reuse evidence only for the owning resource's exact request. */
export async function validateLocalWithInvocationEvidence(
  port: LocalPort,
  arguments_: LocalCodeSystemArguments,
  displayLanguage?: string,
  rootOwned = true,
  delegateMissing = false,
): Promise<CodeSystemValidationResult | null> {
  const evidence = invocationEvidence.get(port);
  const [code, system, display, fhirVersion, version] = arguments_;
  const query = arguments_.length <= 5 ? exactKey([code, system, display, fhirVersion, version, displayLanguage]) : undefined;
  const actualLanguageLocal = evidence?.actualLocalWithLanguage ?? port.validateCodeInLocalCodeSystemWithLanguage?.bind(port);
  const local = actualLanguageLocal && query !== undefined
    ? await actualLanguageLocal(code, system, display, fhirVersion, version, displayLanguage)
    : evidence ? await evidence.actualLocal(...arguments_)
    : await port.validateCodeInLocalCodeSystemOnly(...arguments_);
  const unverifiedExternalRejection = Boolean(
    local
    && !local.valid
    && isExternalCodeSystem(system)
    && !isVerifiedCodeSystemResult(local)
    && !isImportedNamedCodeRejection(local, code, system, fhirVersion, version),
  );
  if (local !== null && !unverifiedExternalRejection) return local;
  if (!evidence || !rootOwned || arguments_.length > 5 || query === undefined) {
    return unverifiedExternalRejection ? null : local;
  }
  const receipt = evidence.exact.get(query);
  if (receipt || !delegateMissing || evidence.attempted.has(query)) return receipt ?? null;
  // A deep Coding needs its own request; another edition/display receipt is not authority.
  const result = await evidence.requestCodeSystem(code, system, display, fhirVersion, version, displayLanguage);
  return result && (isVerifiedCodeSystemResult(result) || isRejectedCodeSystemDisplayResult(result)) ? result : null;
}

/** Resolve only absent local display authority with this run's actual exact display response. */
export function reconcileInvocationDisplayUnknowns(
  port: TerminologyValidationPort,
  issues: ValidationIssue[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  displayLanguage?: string,
): ValidationIssue[] {
  const evidence = invocationEvidence.get(port);
  if (!evidence) return issues;
  return issues.filter(issue => {
    const details = issue.details;
    if (issue.code !== 'terminology-display-unverified' || !details || typeof details !== 'object' || details.localDisplayAuthority !== false
      || typeof details.code !== 'string' || typeof details.system !== 'string' || typeof details.display !== 'string'
      || !Array.isArray(details.requestedCodeSystemVersions)) return true;
    const results = details.requestedCodeSystemVersions.map(version => {
      if (version !== null && typeof version !== 'string') return undefined;
      const query = exactKey([details.code as string, details.system as string, details.display as string,
        fhirVersion, version ?? undefined, displayLanguage]);
      const result = query === undefined ? undefined : evidence.displayExact.get(query);
      return result;
    });
    const accepted = results.some(result => result !== undefined && isVerifiedCodeSystemResult(result)
      && result.valid && result.reason === undefined && !result.incompleteCodeSystem
      && !result.issues?.some(entry => entry.severity === 'error'));
    const rejected = results.length > 0 && results.every(result => result !== undefined && hasAuthoritativeDisplayMismatch(result));
    return !accepted && !rejected;
  });
}

/** Earlier datatype checks can name the same display; embedded resources own separate evidence. */
export function createResourceDisplayReconciler(
  port: TerminologyValidationPort,
  resource: unknown,
  fhirVersion: 'R4' | 'R5' | 'R6',
): TerminologyDisplayReconciler {
  const displays = new Map<string, Record<string, unknown>>();
  const visited = new WeakSet<object>();
  let indexed = false;
  const root = resource && typeof resource === 'object' && !Array.isArray(resource)
    ? resource as Record<string, unknown> : undefined;
  const language = typeof root?.language === 'string' && root.language ? root.language : undefined;
  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, `${path}[${index}]`));
      return;
    }
    const record = value as Record<string, unknown>;
    if (value !== resource && typeof record.resourceType === 'string') return;
    if (typeof record.system === 'string' && typeof record.code === 'string' && typeof record.display === 'string') {
      displays.set(`${path}.display`, record);
    }
    for (const [key, child] of Object.entries(record)) visit(child, `${path}.${key}`);
  };
  return issues => {
    if (!issues.some(issue => issue.code === 'terminology-display-unverified'
      && typeof issue.details === 'object' && issue.details?.localDisplayAuthority === false)) return issues;
    if (!indexed && typeof root?.resourceType === 'string') { visit(resource, root.resourceType); indexed = true; }
    return issues.filter(issue => {
      const coding = typeof issue.path === 'string' ? displays.get(issue.path) : undefined;
      const details = issue.details;
      if (!coding || !details || typeof details !== 'object' || details.code !== coding.code
        || details.system !== coding.system || details.display !== coding.display
        || (typeof coding.version === 'string' && (details.codeSystemVersion ?? details.version) !== coding.version)
        || details.displayLanguage !== language) return true;
      return reconcileInvocationDisplayUnknowns(port, [issue], fhirVersion, language).length > 0;
    });
  };
}
