WITH recent AS MATERIALIZED (
      SELECT id,version,source,project_id,agent_id,slot,normalized_text,updated_at FROM memory_items
      WHERE user_id=$1 AND workspace_id=$2 AND project_id IS NOT DISTINCT FROM $3 AND agent_id IS NOT DISTINCT FROM $4
        AND status IN ('pending','confirmed') AND deleted_at IS NULL
        AND (expires_at IS NULL OR expires_at>statement_timestamp()) ORDER BY updated_at DESC,id LIMIT 65
    )
    SELECT m.id AS from_id,p.id,p.version,p.source,p.project_id,p.agent_id,p.relation FROM memory_items m
    CROSS JOIN LATERAL (
      SELECT r.*,CASE WHEN r.slot=m.slot THEN 'conflict' WHEN similarity(r.normalized_text,m.normalized_text)>=0.8 THEN 'similar'
        ELSE 'related' END AS relation
      FROM (SELECT * FROM recent WHERE id<>m.id ORDER BY updated_at DESC,id LIMIT 64) r
      WHERE r.slot=m.slot OR similarity(r.normalized_text,m.normalized_text)>=0.42
      ORDER BY (r.slot=m.slot) DESC NULLS LAST,similarity(r.normalized_text,m.normalized_text) DESC,r.id LIMIT 4
    ) p WHERE m.id=ANY($5) AND m.user_id=$1 AND m.workspace_id=$2
