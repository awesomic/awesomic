ALTER TABLE agent_turn_settlements
  ADD COLUMN receipt JSONB,
  ADD COLUMN public_receipt JSONB;


ALTER TABLE agent_turn_settlements
  ADD CONSTRAINT agent_turn_settlements_public_receipt_shape_check
    CHECK (
      public_receipt IS NULL
      OR ((
        jsonb_typeof(public_receipt) = 'object'
        AND public_receipt - 'version' - 'stage' - 'receipt' = '{}'::jsonb
        AND jsonb_typeof(public_receipt -> 'version') = 'number'
        AND public_receipt -> 'version' = '1'::jsonb
        AND jsonb_typeof(public_receipt -> 'stage') = 'string'
        AND public_receipt ->> 'stage' IN ('pulled', 'project_files_settled', 'complete', 'failed')
        AND jsonb_typeof(public_receipt -> 'receipt') = 'object'
        AND octet_length(public_receipt::text) <= 64 * 1024
      ) IS TRUE)
    ) NOT VALID;

