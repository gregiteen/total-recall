const failures = {
  auth_store_uninitialized: ['store_read', 'The encrypted credential store has not been initialized'],
  auth_store_unreadable: ['store_read', 'Could not read the encrypted credential store'],
  auth_store_locked: ['store_unlock', 'Unlock auth to read the encrypted credential store'],
  auth_carrier_unavailable: ['store_unlock', 'The credential store carrier did not answer successfully'],
  auth_store_format_refused: ['store_read', 'Plaintext credential store refused; encrypted native auth store required'],
  auth_store_decrypt_failed: ['store_decrypt', 'Failed to decrypt secrets store'],
  auth_audit_busy: ['credential_audit', 'The Auth credential audit store is busy'],
  auth_audit_unavailable: ['credential_audit', 'Could not record the Auth credential audit'],
};

/** Safe to propagate across plugin boundaries. Native messages can contain private paths. */
export class AuthStoreError extends Error {
  constructor(code) {
    const [stage, message] = failures[code];
    super(message);
    this.name = 'AuthStoreError';
    this.code = code;
    this.stage = stage;
  }
}
