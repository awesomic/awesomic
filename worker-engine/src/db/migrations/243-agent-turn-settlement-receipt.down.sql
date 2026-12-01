ALTER TABLE agent_turn_settlements
  DROP CONSTRAINT IF EXISTS agent_turn_settlements_settled_receipt_check,
  DROP CONSTRAINT IF EXISTS agent_turn_settlements_public_receipt_shape_check,
  DROP COLUMN IF EXISTS public_receipt,
  DROP COLUMN IF EXISTS receipt;
