export const STRUCTURE_VERSION = 'native-structure-1';
export const LEXICAL_VERSION = 'lexical-question-1';
export type EnrichmentTarget = 'structure' | 'lexical';
export type QueryMode = 'keywords' | 'question';

// Read on use so operators and the local instance can disable these independently.
export const enrichmentEnabled = (): boolean => process.env.INDEX_ENRICHMENT_ENABLED !== 'false';
export const questionSearchEnabled = (): boolean => process.env.QUESTION_SEARCH_ENABLED !== 'false';
export const enrichmentVersion = (target: EnrichmentTarget): string => target === 'structure' ? STRUCTURE_VERSION : LEXICAL_VERSION;
