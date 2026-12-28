-- History filters hidden answers before limiting the result. Preserve the
-- ordered walk, and keep project deletion checks scoped to one project.
CREATE INDEX conversation_user_history ON research_conversations(user_id,created_at DESC,id);
CREATE INDEX conversation_project_scope ON research_conversations(project_id) WHERE project_id IS NOT NULL;
