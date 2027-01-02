/**
 * Builtin provider profile for AI API (aiapi.network).
 *
 * AI API serves models from several labs through one OpenAI-compatible
 * endpoint at `https://api.aiapi.network/v1`. It needs no request hooks.
 */

import type { ProviderProfile } from '@cleocode/contracts';

/** AI API (aiapi.network) provider profile. */
export const aiapiNetworkProfile: ProviderProfile = {
  name: 'aiapi-network',
  displayName: 'AI API (aiapi.network)',
  authTypes: ['api_key'],
  baseUrl: 'https://api.aiapi.network/v1',
  defaultModel: 'glm-5.3-flash',
  envVars: ['AIAPI_NETWORK_API_KEY'],
};
