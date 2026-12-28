// Generated from workbench/openapi.json by node scripts/domain-types.mjs
export type paths = Record<string, never>;
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Revision: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            artifactId: string;
            name: string;
            media: string;
            hash: string;
            size: number;
            created: number;
            parent: string | null;
            independentParagraphs?: boolean;
            /** @enum {string} */
            origin: "user" | "tool" | "proposal" | "accepted" | "restore";
            task: string | null;
            sources: string[];
        };
        Start: {
            /** Format: uuid */
            session: string;
            goal: string;
            template: string;
            tools: string[];
            parameters?: {
                [key: string]: unknown;
            };
            /** @default [] */
            inputs: string[];
            /** @default local */
            environment: string;
            /** @default {} */
            budget: {
                /** @default 8 */
                calls: number;
                /** @default 4 */
                models: number;
                /** @default 90 */
                seconds: number;
            };
        };
        Task: {
            /** Format: uuid */
            session: string;
            goal: string;
            template: string;
            tools: string[];
            parameters?: {
                [key: string]: unknown;
            };
            /** @default [] */
            inputs: string[];
            /** @default local */
            environment: string;
            budget: {
                /** @default 8 */
                calls: number;
                /** @default 4 */
                models: number;
                /** @default 90 */
                seconds: number;
            };
            /** Format: uuid */
            id: string;
            actor: string;
            parent: string | null;
            created: number;
            provider: string | null;
            models: number;
            /** @enum {string} */
            status: "queued" | "running" | "interrupted" | "waiting" | "succeeded" | "failed" | "cancelled";
            steps: {
                tool: string;
                inputs: string[];
                outputs: string[];
                summary: string;
                /** @enum {string} */
                validation: "pending" | "passed" | "failed" | "human";
                started: number;
                finished: number;
                runs: string[];
            }[];
            pins: {
                [key: string]: string;
            };
            expected: {
                [key: string]: string;
            };
            reason?: string;
            answer?: string;
            choice?: string | null;
            /** Format: uuid */
            accepted?: string;
        };
        Event: {
            seq: number;
            kind: string;
            time: number;
            detail: {
                [key: string]: unknown;
            };
        };
        Edit: {
            name: string;
            media: string;
            base: string | null;
            content: string;
            /**
             * @default utf8
             * @enum {string}
             */
            encoding: "utf8" | "base64";
        };
        Item: {
            title: string;
            /** Format: uuid */
            id: string;
        };
        Catalog: {
            provider: string | null;
            environments: {
                id: string;
                /** @enum {string} */
                connection: "local" | "ssh";
                /** @enum {string} */
                runtime: "workspace" | "container" | "vm";
                programs: string[];
            }[];
            templates: {
                name: string;
                example: string;
                tools: string[];
                parameters?: {
                    [key: string]: unknown;
                };
            }[];
            tools: {
                name: string;
                description: string;
                reads: string[];
                writes: string[];
                requires?: string[];
                parameters: {
                    [key: string]: unknown;
                };
            }[];
        };
        Extensions: {
            id: string;
            version: string;
            formats: {
                [key: string]: string;
            };
            tools: string[];
            templates: string[];
        }[];
        Graph: {
            tasks: {
                key: string;
                depends_on?: string[];
                share_from?: string[];
            }[];
        };
        GraphAnalysis: {
            layers: string[][];
            depth: number;
            count: number;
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
