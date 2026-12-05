const axios = require('axios');

const generateCorrelationId = () =>
  `test-req-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;

const gatewayUrl = process.env.GATEWAY_URL || 'http://localhost:80';

const apiClient = axios.create({
  baseURL: gatewayUrl,
  validateStatus: () => true,
});

const tokenCache = {};

async function loginAs(email, password = 'Password123!') {
  if (tokenCache[email]) {
    return tokenCache[email];
  }
  const res = await apiClient.post('/api/v1/auth/login', { email, password });
  if (res.status !== 200 || !res.data?.access_token) {
    throw new Error(`Failed to login as ${email}: status=${res.status} body=${JSON.stringify(res.data)}`);
  }
  tokenCache[email] = {
    token: res.data.access_token,
    refreshToken: res.data.refresh_token,
    user: res.data.user,
  };
  return tokenCache[email];
}

module.exports = {
  apiClient,
  generateCorrelationId,
  gatewayUrl,
  loginAs,
};
