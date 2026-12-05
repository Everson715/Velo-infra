const { apiClient, generateCorrelationId, loginAs } = require('../utils/apiClient');

describe('API Gateway E2E: Tracking & Telemetry Service (RS256 + Redis GEO)', () => {
  it('rejects unauthenticated and tampered JWT with 401 on POST /api/v1/tracking/update-position', async () => {
    const noAuth = await apiClient.post('/api/v1/tracking/update-position', {
      lat: -23.5505,
      lng: -46.6333,
    });
    expect(noAuth.status).toBe(401);

    const { token: drvToken } = await loginAs('driver@velo.com');
    const tampered = await apiClient.post(
      '/api/v1/tracking/update-position',
      { lat: -23.5505, lng: -46.6333 },
      { headers: { Authorization: `Bearer ${drvToken}bad` } },
    );
    expect(tampered.status).toBe(401);
  });

  it('enforces RBAC: PASSENGER gets 403 on update-position, DRIVER gets 200', async () => {
    const { token: paxToken } = await loginAs('passenger@velo.com');
    const { token: drvToken } = await loginAs('driver@velo.com');
    const correlationId = generateCorrelationId();

    const forbidden = await apiClient.post(
      '/api/v1/tracking/update-position',
      { lat: -23.5505, lng: -46.6333 },
      { headers: { Authorization: `Bearer ${paxToken}` } },
    );
    expect(forbidden.status).toBe(403);

    const ok = await apiClient.post(
      '/api/v1/tracking/update-position',
      { lat: -23.5505, lng: -46.6333 },
      { headers: { Authorization: `Bearer ${drvToken}`, 'X-Correlation-ID': correlationId } },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers['x-correlation-id']).toBe(correlationId);
  });

  it('enforces RBAC on GET /api/v1/tracking/drivers/nearby (DRIVER 403, PASSENGER 200)', async () => {
    const { token: paxToken } = await loginAs('passenger@velo.com');
    const { token: drvToken } = await loginAs('driver@velo.com');

    const forbidden = await apiClient.get(
      '/api/v1/tracking/drivers/nearby?lat=-23.5505&lng=-46.6333&radius=5000',
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(forbidden.status).toBe(403);

    const ok = await apiClient.get(
      '/api/v1/tracking/drivers/nearby?lat=-23.5505&lng=-46.6333&radius=5000',
      { headers: { Authorization: `Bearer ${paxToken}` } },
    );
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.data)).toBe(true);
  });

  it('returns 404 JSON for undefined gateway routes', async () => {
    const res = await apiClient.get('/invalid-path-entirely');
    expect(res.status).toBe(404);
    expect(res.data.error).toBe('Not Found');
  });
});
