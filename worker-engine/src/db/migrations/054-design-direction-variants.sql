
ALTER TABLE design_directions ADD COLUMN IF NOT EXISTS slot_index INT NOT NULL DEFAULT 0;
ALTER TABLE design_directions ADD COLUMN IF NOT EXISTS selected BOOLEAN NOT NULL DEFAULT false;

DROP INDEX IF EXISTS one_direction_per_run;

CREATE UNIQUE INDEX IF NOT EXISTS one_direction_slot_per_run
  ON design_directions(run_id, slot_index);

CREATE UNIQUE INDEX IF NOT EXISTS one_selected_direction_per_run
  ON design_directions(run_id) WHERE selected = true;
