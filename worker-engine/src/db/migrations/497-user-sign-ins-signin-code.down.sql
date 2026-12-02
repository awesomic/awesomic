DELETE FROM user_sign_ins WHERE method = 'signin_code';
ALTER TABLE user_sign_ins DROP CONSTRAINT IF EXISTS user_sign_ins_method_check;
ALTER TABLE user_sign_ins ADD CONSTRAINT user_sign_ins_method_check CHECK (method IN (
  'password', 'register', 'email_verify', 'access_claim',
  'google', 'facebook', 'linkedin', 'marketplace', 'dev_login', 'qr_login', 'impersonation'
));
