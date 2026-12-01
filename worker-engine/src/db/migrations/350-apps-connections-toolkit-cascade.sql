
ALTER TABLE user_app_connections
  DROP CONSTRAINT IF EXISTS user_app_connections_toolkit_fkey;

ALTER TABLE user_app_connections
  ADD CONSTRAINT user_app_connections_toolkit_fkey
    FOREIGN KEY (toolkit) REFERENCES app_catalog(toolkit) ON DELETE CASCADE NOT VALID;
