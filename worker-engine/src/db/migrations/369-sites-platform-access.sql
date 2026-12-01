ALTER TABLE sites
  ADD COLUMN platform_access TEXT NOT NULL DEFAULT 'project'
  CHECK (platform_access IN ('project', 'public'));
