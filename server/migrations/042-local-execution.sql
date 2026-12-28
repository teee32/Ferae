-- One reservation per dispatched tool run, even while its worker is offline.
-- Costs come from the operator's executor configuration, never a request body.
CREATE TABLE local_execution_reservations (
  job_id uuid PRIMARY KEY REFERENCES executor_runs(job_id) ON DELETE CASCADE,
  cpu_cores integer NOT NULL CHECK (cpu_cores > 0),
  memory_mb integer NOT NULL CHECK (memory_mb > 0),
  io_slots integer NOT NULL CHECK (io_slots >= 0),
  child_slots integer NOT NULL CHECK (child_slots >= 0),
  gpu_memory_mb integer NOT NULL CHECK (gpu_memory_mb >= 0)
);
