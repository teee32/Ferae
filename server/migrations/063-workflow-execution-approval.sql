-- An upstream node can produce a version that did not exist at launch.
-- Record the exact additional run permission with the human decision. The
-- original graph/bindings and historical decisions remain unchanged.
ALTER TABLE workflow_decisions
  ADD COLUMN approval_id uuid REFERENCES run_approvals(id),
  ADD CHECK (approval_id IS NULL OR action='approve');
