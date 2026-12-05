const crypto = require('node:crypto');
const { apiClient, generateCorrelationId, loginAs } = require('../utils/apiClient');

describe('API Gateway E2E: Payment & Finance Service (Sync /auth/verify + Idempotency)', () => {
  it('returns 401 without token and enforces DRIVER RBAC on GET /api/v1/payments/balance', async () => {
    const unauth = await apiClient.get('/api/v1/payments/balance');
    expect(unauth.status).toBe(401);

    const { token: paxToken } = await loginAs('passenger@velo.com');
    const forbidden = await apiClient.get('/api/v1/payments/balance', {
      headers: { Authorization: `Bearer ${paxToken}` },
    });
    expect(forbidden.status).toBe(403);

    const { token: drvToken } = await loginAs('driver@velo.com');
    const ok = await apiClient.get('/api/v1/payments/balance', {
      headers: { Authorization: `Bearer ${drvToken}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.data.availableBalance).toBeDefined();
  });

  it('supports passenger methods + authorize + idempotent capture without double credit', async () => {
    const { token: paxToken } = await loginAs('passenger@velo.com');
    const { token: drvToken, user: drvUser } = await loginAs('driver@velo.com');
    const correlationId = generateCorrelationId();

    const methodRes = await apiClient.post(
      '/api/v1/payments/methods',
      { gatewayToken: `tok_e2e_${Date.now()}`, lastFour: '4242' },
      { headers: { Authorization: `Bearer ${paxToken}`, 'X-Correlation-ID': correlationId } },
    );
    expect(methodRes.status).toBe(201);
    expect(methodRes.headers['x-correlation-id']).toBe(correlationId);

    const tripId = crypto.randomUUID();
    const authRes = await apiClient.post(
      '/api/v1/payments/authorize',
      {
        tripId,
        driverId: drvUser.id,
        paymentMethodId: methodRes.data.id,
        amount: 15.0,
      },
      { headers: { Authorization: `Bearer ${paxToken}` } },
    );
    expect(authRes.status).toBe(201);
    expect(authRes.data.status).toBe('AUTHORIZED');

    const cap1 = await apiClient.post(
      '/api/v1/payments/capture',
      { tripId, amount: 15.0 },
      { headers: { Authorization: `Bearer ${drvToken}`, 'X-Idempotency-Key': tripId } },
    );
    expect(cap1.status).toBe(200);
    expect(cap1.data.status).toBe('CAPTURED');

    const bal1 = await apiClient.get('/api/v1/payments/balance', {
      headers: { Authorization: `Bearer ${drvToken}` },
    });

    const cap2 = await apiClient.post(
      '/api/v1/payments/capture',
      { tripId, amount: 15.0 },
      { headers: { Authorization: `Bearer ${drvToken}`, 'X-Idempotency-Key': tripId } },
    );
    expect(cap2.status).toBe(200);

    const bal2 = await apiClient.get('/api/v1/payments/balance', {
      headers: { Authorization: `Bearer ${drvToken}` },
    });
    expect(bal2.data.availableBalance).toBe(bal1.data.availableBalance);
  });
});
