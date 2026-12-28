// Generated from docs/openapi.json by node scripts/domain-types.mjs
export type paths = Record<string, never>;
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Version: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            artifact_id: string;
            /** Format: uuid */
            project_id: string;
            /** Format: uuid */
            author_id: string;
            kind: string;
            /** Format: uuid */
            parent_id: string | null;
            input_version_ids: string[];
            /** Format: uuid */
            run_id: string | null;
            byte_size: number;
            sha256: string;
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            sealed_at: string | null;
            received_chunks: number[];
            chunk_bytes: number;
        } & {
            [key: string]: unknown;
        };
        Run: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            project_id: string;
            event_cursor: string;
            status: string;
            stage: string;
            input: {
                /** Format: uuid */
                project_id: string;
                kind: string;
                /** Format: uuid */
                artifact_id?: string | null;
                /** Format: uuid */
                expected_version_id?: string | null;
                input_version_ids: string[];
                tool: string;
                version: string;
                environment: string;
            } & {
                [key: string]: unknown;
            };
            /** Format: date-time */
            created_at: string;
            /** Format: date-time */
            updated_at: string;
            error_code: string | null;
            result: ({
                /** Format: uuid */
                artifact_id: string;
                /** Format: uuid */
                version_id: string;
            } & {
                [key: string]: unknown;
            }) | null;
            dispatch_checks: number;
            submit_reservations: number | null;
            queue_ms: number | null;
            execution_ms: number | null;
            publication_ms: number | null;
            output_bytes: number | null;
            tool_calls: number | null;
            model_tokens: number | null;
        } & {
            [key: string]: unknown;
        };
        Binding: {
            tool: string;
            version: string;
            environment: string;
        } & {
            [key: string]: unknown;
        };
        Artifact: {
            /** Format: uuid */
            id: string;
            kind: string;
            /** Format: uuid */
            head_id: string;
            byte_size: number;
            sha256: string;
            /** Format: date-time */
            sealed_at: string;
        } & {
            [key: string]: unknown;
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
