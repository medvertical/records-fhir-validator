/**
 * ValueSet and CodeSystem FHIR Resource Types
 *
 * Shared FHIR ValueSet and CodeSystem structural interfaces for
 * ValueSet validation infrastructure.
 */

export interface ValueSetComposeInclude {
    /** CodeSystem URL to include codes from */
    system?: string;
    /** Optional CodeSystem version for this include */
    version?: string;
    /** Explicit list of concepts to include */
    concept?: Array<Pick<CodeSystemConcept, 'code' | 'display' | 'designation'>>;
    /** ValueSets to include (deep composition — requires recursive resolution) */
    valueSet?: string[];
    /** Filter expressions, e.g. `concept is-a 22298006` */
    filter?: Array<{ property: string; op: string; value: string }>;
}

export interface ValueSetComposeExclude {
    system?: string;
    version?: string;
    concept?: Array<{ code: string }>;
    valueSet?: string[];
    filter?: Array<{ property: string; op: string; value: string }>;
}

export interface ValueSet {
    resourceType: 'ValueSet';
    language?: string;
    url: string;
    version?: string;
    name?: string;
    status: string;
    meta?: { tag?: Array<{ system?: string; code?: string }> };
    extension?: Array<{ url: string; valueBoolean?: boolean }>;
    compose?: {
        inactive?: boolean;
        lockedDate?: string;
        include?: ValueSetComposeInclude[];
        exclude?: ValueSetComposeExclude[];
    };
    expansion?: {
        total?: number;
        offset?: number;
        extension?: Array<{ url: string; valueBoolean?: boolean }>;
        parameter?: Array<{ name: string; valueBoolean?: boolean; valueString?: string; valueInteger?: number;
            valueUri?: string; valueCode?: string; valueDecimal?: number; valueDateTime?: string }>;
        contains?: ValueSetExpansionContains[];
    };
}

export interface ValueSetExpansionContains {
    system?: string;
    version?: string;
    code: string;
    abstract?: boolean;
    display?: string;
    designation?: Array<{
        language?: string;
        use?: { system?: string; code?: string; display?: string };
        value: string;
    }>;
    contains?: ValueSetExpansionContains[];
}

export interface CodeSystemConceptProperty {
    code: string;
    valueCode?: string;
    valueString?: string;
    valueBoolean?: boolean;
    valueCoding?: {
        system?: string;
        version?: string;
        code?: string;
    };
}

export interface CodeSystemConcept {
    code: string;
    display?: string;
    definition?: string;
    designation?: Array<{
        language?: string;
        use?: {
            system?: string;
            code?: string;
            display?: string;
        };
        value?: string;
    }>;
    /**
     * Named by `CodeSystem.property`. The hierarchy lives here rather than in
     * `concept.concept` for every v3 CodeSystem HL7 Terminology ships.
     */
    property?: CodeSystemConceptProperty[];
    concept?: CodeSystemConcept[];
}

export interface CodeSystemPropertyDefinition {
    code: string;
    uri?: string;
    description?: string;
    type?: string;
}

export interface CodeSystemFilterDefinition {
    code: string;
    description?: string;
    operator?: string[];
    value?: string;
}

export interface CodeSystem {
    compositional?: boolean;
    resourceType: 'CodeSystem';
    language?: string;
    hierarchyMeaning?: 'grouped-by' | 'is-a' | 'part-of' | 'classified-with';
    caseSensitive?: boolean;
    versionNeeded?: boolean;
    url: string;
    version?: string;
    count?: number;
    meta?: { tag?: Array<{ system?: string; code?: string }> };
    extension?: Array<{ url: string; valueBoolean?: boolean }>;
    /**
     * `complete` | `example` | `fragment` | `not-present` | `supplement`.
     * A supplement only adds properties/designations to another CodeSystem.
     */
    content?: 'complete' | 'example' | 'fragment' | 'not-present' | 'supplement';
    /**
     * For `content: supplement`: canonical URL of the base CodeSystem this
     * supplement extends. Supplements contribute properties/designations but
     * the codes they reference must already exist in the base system.
     */
    supplements?: string;
    property?: CodeSystemPropertyDefinition[];
    filter?: CodeSystemFilterDefinition[];
    concept?: CodeSystemConcept[];
}
