const setup = 'total-recall ai-models profile set --app decision --use default --provider openrouter --model <model-id>';

// Stable failure codes emitted by decision run. Git resolves these to fixed text.
const messages = {
  profile_missing: `No model configured. Create the decision/default profile with: ${setup}`,
  profile_invalid: `The decision/default profile must have an OpenAI or OpenRouter model. Update it with: ${setup}`,
  profile_unavailable: 'Could not read the decision/default profile. Check: total-recall ai-models profile get --app decision --use default',
  config_invalid: 'Invalid saved Decision configuration',
  credential_missing: 'No configured Decision credential found in Auth',
  auth_unavailable: 'Could not read the configured Decision credential from Auth',
  auth_store_uninitialized: 'The Auth credential store has not been initialized',
  auth_store_unreadable: 'Could not read the Auth credential store',
  auth_store_locked: 'The Auth credential store could not be unlocked',
  auth_carrier_unavailable: 'The Auth credential carrier could not be read',
  auth_store_format_refused: 'Auth refused the credential store format',
  auth_store_decrypt_failed: 'Auth could not decrypt the credential store',
  auth_audit_busy: 'The Auth credential audit store is busy',
  auth_audit_unavailable: 'Auth could not record a credential audit entry',
  credential_invalid: 'Invalid credential name',
  credential_endpoint: 'The OpenRouter credential is only available to the official Decisions endpoint',
  provider_invalid: 'Decision provider must be openai or openrouter',
  timeout_invalid: 'Invalid decision timeout',
  endpoint_invalid: 'Decision endpoint must be an HTTPS URL without credentials, a query or a fragment',
  endpoint_override: 'Decision endpoint override is outside the configured provider',
  openai_endpoint_override: 'The OpenAI provider uses its documented endpoint only',
  option_value_required: 'A Decision option requires a value',
  question_set_unreadable: 'Could not read the Decision question set',
  question_set_missing: 'Decision question set not found',
  questions_json_invalid: 'Invalid --questions (must be JSON or file path)',
  state_json_invalid: 'Invalid --state (must be JSON or file path)',
  questions_invalid: 'Supply a non-empty map of typed questions with --questions or --set',
  state_invalid: 'State must be a JSON object',
  provider_failed: 'Decision request failed or timed out',
  ledger_write_failed: 'Could not record the Decision outcome',
  run_failed: 'Decision could not complete the request',
};

export class DecisionFailure extends Error {
  constructor(code, message = messages[code], diagnostic) {
    super(message);
    this.code = code;
    if (diagnostic) this.diagnostic = { code, ...diagnostic };
  }
}
