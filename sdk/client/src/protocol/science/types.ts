import type { operations } from '../../generated-api.js';

export type Study = operations['get_projects__projectId_science__id']['responses'][200]['content']['application/json'];
export type Draft = Study['draft'];
export type Hypothesis = Draft['hypotheses'][number];
export type Evidence = Draft['evidence'][number];
export type Source = NonNullable<Evidence['source']>;
export type ExperimentPlan = Draft['plan'];
export type Claim = Draft['claims'][number];
