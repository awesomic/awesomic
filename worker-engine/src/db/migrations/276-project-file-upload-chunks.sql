CREATE TABLE IF NOT EXISTS project_file_upload_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_id uuid NOT NULL, project_id uuid NOT NULL, uploader_id uuid NOT NULL,
  declared_size_bytes bigint NOT NULL CHECK (declared_size_bytes > 0), chunk_bytes integer NOT NULL DEFAULT 4194304 CHECK (chunk_bytes = 4194304),
  acknowledged_bytes bigint NOT NULL DEFAULT 0 CHECK (acknowledged_bytes >= 0), next_index integer NOT NULL DEFAULT 0 CHECK (next_index >= 0),
  CONSTRAINT project_file_upload_sessions_ack_bound CHECK (acknowledged_bytes <= declared_size_bytes),
  state text NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading','assembly_queued','assembling','cancel_requested','cleanup_queued','ready','failed','cancelled','expired')),
  lease_until timestamptz, fence_token uuid, final_checksum_sha256 text CHECK (final_checksum_sha256 IS NULL OR final_checksum_sha256 ~ '^[0-9a-f]{64}$'), error_code text,
  CONSTRAINT project_file_upload_sessions_assembly_lease CHECK (state <> 'assembling' OR (lease_until IS NOT NULL AND fence_token IS NOT NULL)),
  CONSTRAINT project_file_upload_sessions_ready_terminal CHECK (state <> 'ready' OR (final_checksum_sha256 IS NOT NULL AND error_code IS NULL)),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '2 hours',
  parts_cleaned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(file_id)
);
CREATE INDEX IF NOT EXISTS project_file_upload_sessions_queue_idx ON project_file_upload_sessions(state, lease_until, updated_at);
CREATE INDEX IF NOT EXISTS project_file_upload_sessions_uploader_active_idx ON project_file_upload_sessions(uploader_id) WHERE state IN ('uploading','assembly_queued','assembling','cancel_requested','cleanup_queued');
CREATE INDEX IF NOT EXISTS project_file_upload_sessions_project_active_idx ON project_file_upload_sessions(project_id) WHERE state IN ('uploading','assembly_queued','assembling','cancel_requested','cleanup_queued');
CREATE TABLE IF NOT EXISTS project_file_upload_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid NOT NULL REFERENCES project_file_upload_sessions(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0), offset_bytes bigint NOT NULL CHECK (offset_bytes >= 0), size_bytes integer NOT NULL CHECK (size_bytes > 0),
  checksum_sha256 text NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'), staging_key text NOT NULL UNIQUE, reservation_token uuid NOT NULL, state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','stored','superseded')),
  lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(), stored_at timestamptz,
  CONSTRAINT project_file_upload_chunks_lifecycle CHECK ((state='reserved' AND lease_until IS NOT NULL AND stored_at IS NULL) OR (state='stored' AND stored_at IS NOT NULL) OR state='superseded')
);
CREATE UNIQUE INDEX IF NOT EXISTS project_file_upload_chunks_live_idx ON project_file_upload_chunks(session_id, chunk_index) WHERE state IN ('reserved','stored');
CREATE INDEX IF NOT EXISTS project_file_upload_chunks_session_idx ON project_file_upload_chunks(session_id, chunk_index, created_at);
CREATE TABLE IF NOT EXISTS project_file_upload_assembly_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid NOT NULL REFERENCES project_file_upload_sessions(id) ON DELETE CASCADE,
  fence_token uuid NOT NULL, candidate_key text NOT NULL UNIQUE, state text NOT NULL DEFAULT 'writing' CHECK (state IN ('writing','stored','activated','discarded')),
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes > 0), checksum_sha256 text CHECK (checksum_sha256 IS NULL OR checksum_sha256 ~ '^[0-9a-f]{64}$'), lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(session_id, fence_token),
  CONSTRAINT project_file_upload_assembly_lifecycle CHECK ((state='writing' AND lease_until IS NOT NULL) OR (state IN ('stored','activated') AND size_bytes IS NOT NULL AND checksum_sha256 IS NOT NULL) OR state='discarded')
);
CREATE INDEX IF NOT EXISTS project_file_upload_assembly_attempts_session_idx ON project_file_upload_assembly_attempts(session_id, created_at);
