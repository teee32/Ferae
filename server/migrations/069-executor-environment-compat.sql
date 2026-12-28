-- 044 and 065 persisted the same private executor UUID under different
-- names. Never reconstruct either pin from a tool label, current deployment
-- or payload. A conflicting pair fails the CHECK and rolls back the upgrade.
UPDATE executor_runs
SET bound_environment_id=coalesce(bound_environment_id,environment_id),
    environment_id=coalesce(environment_id,bound_environment_id),
    binding_recorded=true
WHERE (bound_environment_id IS NOT NULL OR environment_id IS NOT NULL)
  AND (bound_environment_id IS DISTINCT FROM environment_id OR NOT binding_recorded);

ALTER TABLE executor_runs ADD CONSTRAINT executor_environment_consistent CHECK (
  bound_environment_id IS NOT DISTINCT FROM environment_id
  AND (environment_id IS NULL OR binding_recorded)
);

-- A public tool recorded by 065 is also a pin (true, NULL). An offline
-- operator may fill a pre-044 unknown once using an approved archive.
CREATE FUNCTION pin_executor_environment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.binding_recorded AND
    (OLD.environment_id IS DISTINCT FROM NEW.environment_id OR
     OLD.bound_environment_id IS DISTINCT FROM NEW.bound_environment_id OR
     NOT NEW.binding_recorded) THEN
    RAISE EXCEPTION 'Cannot change a recorded executor environment'
      USING ERRCODE='23514', CONSTRAINT='executor_environment_immutable';
  END IF;
  NEW.environment_id := coalesce(NEW.environment_id,NEW.bound_environment_id);
  NEW.bound_environment_id := coalesce(NEW.bound_environment_id,NEW.environment_id);
  IF NEW.environment_id IS NOT NULL THEN NEW.binding_recorded := true; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pin_executor_environment
  BEFORE INSERT OR UPDATE OF environment_id,bound_environment_id,binding_recorded ON executor_runs
  FOR EACH ROW EXECUTE FUNCTION pin_executor_environment();
