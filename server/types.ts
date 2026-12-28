export interface User {
  id: string;
  workspace_id: string;
  name: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
}

export interface SessionContext {
  id: string;
  token_hash: string;
  csrf_token: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
    session: SessionContext | null;
  }
}
