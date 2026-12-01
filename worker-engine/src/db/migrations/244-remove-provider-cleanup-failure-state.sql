UPDATE provider_subscription_accounts
   SET status = CASE
         WHEN status IN ('disabled', 'revoked') THEN status
         WHEN cleanup_recovery_error_code IN ('auth_expired', 'decrypt_failed', 'materialize_failed') THEN 'attention'
         ELSE 'ready'
       END,
       last_error_code = CASE
         WHEN cleanup_recovery_error_code IN (
           'feature_disabled',
           'provider_disabled',
           'risk_ack_required',
           'auth_expired',
           'provider_limit',
           'account_in_use',
           'decrypt_failed',
           'disconnected_mid_turn',
           'selection_stale',
           'materialize_failed',
           'connect_validation_failed',
           'device_flow_expired',
           'device_flow_cancelled',
           'device_flow_unavailable'
         )
         THEN cleanup_recovery_error_code
         ELSE NULL
       END,
       cleanup_recovery_error_code = NULL,
       updated_at = NOW()
 WHERE last_error_code = 'cleanup_failed';
