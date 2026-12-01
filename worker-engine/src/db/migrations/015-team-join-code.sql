ALTER TABLE teams ADD COLUMN join_code UUID UNIQUE DEFAULT NULL;
CREATE INDEX idx_teams_join_code ON teams(join_code) WHERE join_code IS NOT NULL;
