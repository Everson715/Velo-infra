const { apiClient, generateCorrelationId, loginAs } = require('../utils/apiClient');

describe('API Gateway E2E: Identity & Driver Service (IAM / OIDC)', () => {
  it('GET /health returns 200 and echoes X-Correlation-ID', async () => {
    const correlationId = generateCorrelationId();
    const res = await apiClient.get('/health', {
      headers: { 'X-Correlation-ID': correlationId },
    });
    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toBe(correlationId);
  });

  it('blocks internal endpoints /auth/verify and /auth/public-key publicly with 403', async () => {
    const verifyRes = await apiClient.get('/api/v1/auth/verify');
    expect(verifyRes.status).toBe(403);

    const pubKeyRes = await apiClient.get('/api/v1/auth/public-key');
    expect(pubKeyRes.status).toBe(403);
  });

  it('GET /api/v1/auth/certs exposes valid RS256 JWKS', async () => {
    const res = await apiClient.get('/api/v1/auth/certs');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.data.keys)).toBe(true);
    expect(res.data.keys[0].alg).toBe('RS256');
    expect(res.data.keys[0].kty).toBe('RSA');
  });

  it('POST /api/v1/users/register rejects self-registration as admin (422)', async () => {
    const res = await apiClient.post('/api/v1/users/register', {
      name: 'Blocked Admin',
      email: `blocked-${Date.now()}@velo.com`,
      password: 'Password123!',
      password_confirmation: 'Password123!',
      role: 'admin',
    });
    expect(res.status).toBe(422);
  });

  it('POST /api/v1/auth/login returns RS256 JWT with sub, iss, aud, exp, jti, roles', async () => {
    const { token } = await loginAs('passenger@velo.com');
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.sub).toBeDefined();
    expect(payload.iss).toBe('velo-identity');
    expect(payload.aud).toBe('velo-ecosystem');
    expect(payload.exp).toBeDefined();
    expect(payload.jti).toBeDefined();
    expect(payload.roles).toContain('passenger');
  });

  it('GET /api/v1/me returns 401 without token, 401 tampered, and 200 with valid JWT', async () => {
    const noToken = await apiClient.get('/api/v1/me');
    expect(noToken.status).toBe(401);

    const { token } = await loginAs('passenger@velo.com');
    const tampered = await apiClient.get('/api/v1/me', {
      headers: { Authorization: `Bearer ${token}tampered` },
    });
    expect(tampered.status).toBe(401);

    const valid = await apiClient.get('/api/v1/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(valid.status).toBe(200);
    expect(valid.data.user.email).toBe('passenger@velo.com');
  });

  it('POST /api/v1/drivers/:id/approve enforces ADMIN RBAC (401/403)', async () => {
    const { token: paxToken } = await loginAs('passenger@velo.com');
    const { user: driverUser } = await loginAs('driver@velo.com');

    const unauth = await apiClient.post(`/api/v1/drivers/${driverUser.id}/approve`);
    expect(unauth.status).toBe(401);

    const forbidden = await apiClient.post(
      `/api/v1/drivers/${driverUser.id}/approve`,
      {},
      { headers: { Authorization: `Bearer ${paxToken}` } },
    );
    expect(forbidden.status).toBe(403);
  });
});
