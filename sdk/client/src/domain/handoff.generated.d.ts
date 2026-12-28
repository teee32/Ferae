// Generated from docs/openapi.json by node scripts/domain-types.mjs
export type paths = Record<string, never>;
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Handoff: {
            version: number;
            decisions: string;
            todos: string;
            selected: {
                /** Format: uuid */
                artifact_id: string;
                /** Format: uuid */
                version_id: string;
            }[];
            suggestions: string[];
            /** Format: uuid */
            project_id: string;
            /** Format: uuid */
            author_id: string | null;
            /** Format: date-time */
            created_at: string | null;
        };
        HandoffEdit: {
            version: number;
            decisions: string;
            todos: string;
            selected: {
                /** Format: uuid */
                artifact_id: string;
                /** Format: uuid */
                version_id: string;
            }[];
            suggestions: string[];
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export type operations = Record<string, never>;
