export interface paths {
    "/api/v1/openapi.json": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 读取本独立宿主的 OpenAPI 契约 */
        get: operations["workbenchOpenapi"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/agent-graphs/validate": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 校验任务依赖和可执行次序 */
        post: operations["validateGraph"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/extensions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 列出当前宿主的扩展描述 */
        get: operations["extensions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/catalog": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 列出已配置的工具、模板和执行环境 */
        get: operations["catalog"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 列出当前账号可访问的工作区 */
        get: operations["list"];
        put?: never;
        /** 创建工作区 */
        post: operations["create"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 读取工作区版本、会话和任务快照 */
        get: operations["snapshot"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/access": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 更新账号对当前工作区的访问权限 */
        post: operations["membership"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/sessions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 在当前工作区创建会话 */
        post: operations["session"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 以预期版本提交新的内容 */
        post: operations["edit"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 读取不可变版本元数据 */
        get: operations["version"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions/{id}/content": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 下载指定版本字节 */
        get: operations["download"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions/{id}/diff/{to}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 对比指定的两个版本 */
        get: operations["diff"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions/{id}/restore": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 基于历史版本生成新的当前版本 */
        post: operations["restore"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions/{id}/edit-context": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 读取指定版本上的编辑上下文 */
        get: operations["editContext"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/edit-boundaries": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 创建编辑保护边界 */
        post: operations["protect"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/edit-boundaries/{id}/remove": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 移除编辑保护边界 */
        post: operations["unprotect"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/versions/{id}/edit-diff": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 读取编辑差异及其保护检查结果 */
        get: operations["editDiff"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 启动固定输入版本的新任务 */
        post: operations["start"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 查询任务状态和输出 */
        get: operations["getTask"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks/{id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 取消任务并阻止后续发布 */
        post: operations["cancel"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks/{id}/resume": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 从上一次确认的执行步骤继续 */
        post: operations["resume"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks/{id}/review": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 接受或拒绝任务提出的版本 */
        post: operations["review"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks/{id}/continue": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** 基于现有任务继续工作 */
        post: operations["continueTask"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/workspaces/{space}/tasks/{id}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** 从序号之后订阅工作区任务事件 */
        get: operations["events"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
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
        Extensions: {
            id: string;
            version: string;
            formats: {
                [key: string]: string;
            };
            tools: string[];
            templates: string[];
        }[];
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
        Title: {
            title: string;
        };
        Item: {
            title: string;
            /** Format: uuid */
            id: string;
        };
        Items: {
            title: string;
            /** Format: uuid */
            id: string;
        }[];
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
        Revisions: {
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
        }[];
        Restore: {
            base: string | null;
        };
        Retry: {
            /** @constant */
            confirmRetry: true;
        };
        Protect: {
            /** Format: uuid */
            revision_id: string;
            kind: string;
            object_id: string;
            /** Format: uuid */
            job_id?: string;
            /** Format: uuid */
            id?: string;
        };
        BoundaryId: {
            /** Format: uuid */
            id: string;
        };
        EditContext: {
            /** Format: uuid */
            revision_id: string;
            /** Format: uuid */
            artifactId: string;
            path: string;
            objects: {
                kind: string;
                object_id: string;
                start: number;
                end: number;
            }[];
            boundaries: {
                kind: string;
                object_id: string;
                /** Format: uuid */
                id: string;
                job_id: string | null;
                /** Format: uuid */
                revision_id: string;
                /** @enum {string} */
                status: "protected" | "needs_confirmation";
                locations: {
                    start: number;
                    end: number;
                }[];
            }[];
        };
        EditReview: {
            choice: string | null;
            groups?: string[];
        };
        EditDiff: {
            /** Format: uuid */
            revision_id: string;
            stale: boolean;
            groups: {
                id: string;
                before: string;
                replacement: string;
                start: number;
                end: number;
                conflicts: {
                    boundary_id: string | null;
                    reason: string;
                    path: string;
                }[];
            }[];
        };
        Review: {
            choice: string | null;
            groups?: string[];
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
        Tasks: {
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
        }[];
        Event: {
            seq: number;
            kind: string;
            time: number;
            detail: {
                [key: string]: unknown;
            };
        };
        Access: {
            actor: string;
            allow: boolean;
        };
        Diff: {
            from: string;
            to: string;
            lines: {
                value: string;
                added: boolean;
                removed: boolean;
                count: number;
            }[] | null;
        };
        Snapshot: {
            heads: {
                [key: string]: string;
            };
            sessions: {
                title: string;
                /** Format: uuid */
                id: string;
            }[];
            revisions: {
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
            }[];
            tasks: {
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
            }[];
        };
        Error: {
            error: string;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    workbenchOpenapi: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OpenAPI 3.1 */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        openapi: string;
                        info: Record<string, never>;
                        paths: Record<string, never>;
                        components: Record<string, never>;
                    };
                };
            };
        };
    };
    validateGraph: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Graph"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GraphAnalysis"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    extensions: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Extensions"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    catalog: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Catalog"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Items"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    create: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Title"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Item"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    snapshot: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Snapshot"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    membership: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Access"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Access"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    session: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Title"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Item"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    edit: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Edit"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Revision"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    version: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 不可变版本 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Revision"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    download: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 不可变版本 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/octet-stream": string;
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    diff: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 不可变版本 ID */
                id: string;
                /** @description 目标版本 ID */
                to: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Diff"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    restore: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 不可变版本 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Restore"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Revision"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    editContext: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 不可变版本 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EditContext"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    protect: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Protect"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["BoundaryId"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    unprotect: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 编辑边界 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["BoundaryId"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    editDiff: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 不可变版本 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EditDiff"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    start: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Start"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    getTask: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 任务 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    cancel: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 任务 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    resume: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 任务 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Retry"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    review: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 任务 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Review"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    continueTask: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 任务 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Start"];
            };
        };
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
    events: {
        parameters: {
            query?: {
                /** @description 只读取此序号之后的事件。 */
                after?: number;
            };
            header?: {
                /** @description 最后已处理的事件序号，按流保存。 */
                "Last-Event-ID"?: string;
            };
            path: {
                /** @description 工作区 ID */
                space: string;
                /** @description 任务 ID */
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description OK */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "text/event-stream": string;
                };
            };
            /** @description Error */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Error"];
                };
            };
        };
    };
}
