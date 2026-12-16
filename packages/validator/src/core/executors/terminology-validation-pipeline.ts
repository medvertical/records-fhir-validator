import { createResourceDisplayReconciler, createTerminologyEvidencePort, type TerminologyDisplayReconciler } from './terminology-validation-evidence-port.js';
import type { ProfileSourceContext } from '../../persistence/index.js';
import {
  dedupeTerminologyBindingEvidence,
  type TerminologyBindingEvidence,
  type ValidationIssue,
} from '@records-fhir/validation-types';
import { withTerminologyBindingEvidenceCollector } from '../../validators/terminology-binding-evidence-context.js';
import type { ValueSetCache } from '../../validators/valueset-cache.js';
import { getDefaultUcumCodeValidator, UCUM_SYSTEM_URL } from '../../validators/ucum-validator.js';
import { resolveCodeSystemVersion } from '../../validators/terminology-config-snapshot.js';
import { instanceElementPaths, loadContentReferenceSources } from '../content-reference-elements.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import type { SupportingResourceRegistry } from '../supporting-resource-registry.js';
import { CodeSystemReferenceLookupCache } from './terminology-code-system-reference-rules.js';
import { TerminologyElementPlanCache } from './terminology-element-plan-cache.js';
import { validateTerminologyElement } from './terminology-element-validator.js';
import { appendTerminologyFailure } from './terminology-executor-helpers.js';
import { createTerminologyGlobalRules } from './terminology-global-rule-plan.js';
import { filterStructureContainedDisplayIssues } from '../../validators/valueset-contained-resolver.js';
import { TerminologySlicePlanCache } from './terminology-slice-plan-cache.js';
import type { TerminologyValidationPort } from './terminology-validation-port.js';

export interface TerminologyValidationContext {
  resource: unknown;
  /** Falls back to `resource.resourceType`; only needed for embedded non-resource values. */
  resourceType?: string;
  structureDef: StructureDefinition;
  getValueAtPath: (resource: unknown, path: string) => unknown;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  sourceContext?: ProfileSourceContext;
  onDisplayEvidence?: (reconcile: TerminologyDisplayReconciler) => void;
  onBindingEvidence?: (evidence: TerminologyBindingEvidence[]) => void;
}

/** Resolves the definitions absolute contentReferences name. */
export type StructureDefinitionLoad = (
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
) => Promise<StructureDefinition | null>;

export type ReferencedStructureDefinitionLoad = (
  url: string,
  source: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
) => Promise<StructureDefinition | null>;

const ELEMENT_CONCURRENCY = 8;

/** Coordinates terminology validation rules and their runtime caches. */
export class TerminologyValidationPipeline {
  private readonly elementPlanCache = new TerminologyElementPlanCache();
  private readonly slicePlanCache = new TerminologySlicePlanCache();
  private readonly codeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache();
  private readonly ucumValidator = getDefaultUcumCodeValidator();

  constructor(
    private readonly valueSetValidator: TerminologyValidationPort,
    private readonly valueSetCache: ValueSetCache,
    private readonly loadStructureDefinition?: StructureDefinitionLoad,
    private readonly supportingResources?: SupportingResourceRegistry,
    private readonly loadReferencedStructureDefinition?: ReferencedStructureDefinitionLoad,
  ) {}

  clearCache(): void {
    this.codeSystemReferenceLookupCache.clear();
  }

  async validate(context: TerminologyValidationContext): Promise<ValidationIssue[]> {
    const run = () => withTerminologyBindingEvidenceCollector(async collector => {
      const issues = await this.validateScoped(context);
      context.onBindingEvidence?.(dedupeTerminologyBindingEvidence(collector));
      return issues;
    });
    return this.valueSetValidator.withSourceContext?.(context.sourceContext, run) ?? run();
  }

  private async validateScoped(context: TerminologyValidationContext): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    const valueSetValidator = createTerminologyEvidencePort(this.valueSetValidator);
    const failureMessages = new Set<string>();
    const { resource, structureDef, getValueAtPath, sourceContext } = context;
    this.valueSetValidator.setSourceContext?.(sourceContext);
    const profileUrl = typeof structureDef.url === 'string' ? structureDef.url : undefined;
    const fhirVersion = context.fhirVersion ?? 'R4';
    const ucumVersion = resolveCodeSystemVersion(this.valueSetValidator.getResolutionConfig?.() ?? {}, UCUM_SYSTEM_URL);

    const load = this.loadReferencedStructureDefinition
      ? (url: string) => this.loadReferencedStructureDefinition!(url, structureDef, fhirVersion)
      : this.loadStructureDefinition
        ? (url: string) => this.loadStructureDefinition!(url, fhirVersion)
        : undefined;
    const contentReferenceSources = load
      ? await loadContentReferenceSources(structureDef, load)
      : undefined;
    const elementPlan = this.elementPlanCache.get(structureDef, instanceElementPaths(resource), contentReferenceSources);
    for (let offset = 0; offset < elementPlan.length; offset += ELEMENT_CONCURRENCY) {
      const chunk = elementPlan.slice(offset, offset + ELEMENT_CONCURRENCY);
      const outcomes = await Promise.all(chunk.map(async elementDef => {
        try {
          const elementIssues = await validateTerminologyElement(
            {
              resource,
              elementDef,
              structureDef,
              getValueAtPath,
              profileUrl,
              fhirVersion,
              sourceContext,
            },
            {
              valueSetCache: this.valueSetCache,
              valueSetValidator,
              slicePlanCache: this.slicePlanCache,
              codeSystemReferenceLookupCache: this.codeSystemReferenceLookupCache,
              ucumValidator: this.ucumValidator,
              ucumVersion,
            },
          );
          return { elementDef, elementIssues };
        } catch (error) {
          return { elementDef, error };
        }
      }));
      for (const outcome of outcomes) {
        if ('error' in outcome) {
          appendTerminologyFailure(
            issues,
            failureMessages,
            outcome.error,
            resource,
            structureDef,
            profileUrl,
            outcome.elementDef.path,
          );
        } else {
          issues.push(...outcome.elementIssues);
        }
      }
    }

    const globalRules = createTerminologyGlobalRules({
      resource,
      existingIssues: issues,
      ucumValidator: this.ucumValidator,
      ucumVersion,
      valueSetValidator,
      fhirVersion,
      sourceContext,
      supportingResources: this.supportingResources,
      valueSetCache: this.valueSetCache,
      codeSystemReferenceLookupCache: this.codeSystemReferenceLookupCache,
    });
    for (const rule of globalRules) {
      try {
        issues.push(...(await rule()));
      } catch (error) {
        appendTerminologyFailure(
          issues,
          failureMessages,
          error,
          resource,
          structureDef,
          profileUrl,
        );
      }
    }
    context.onDisplayEvidence?.(createResourceDisplayReconciler(valueSetValidator, resource, fhirVersion));
    const displayLanguage = (resource as { language?: unknown })?.language;
    return filterStructureContainedDisplayIssues(
      issues,
      structureDef,
      typeof displayLanguage === 'string' && displayLanguage ? displayLanguage : undefined,
    );
  }
}
