const { apiClient, generateCorrelationId, loginAs } = require('../utils/apiClient');

describe('API Gateway E2E: Trip Matching Service (JWKS + RBAC + State Machine)', () => {
  const tripPayload = {
    origin_lat: -23.5505,
    origin_lng: -46.6333,
    dest_lat: -23.5615,
    dest_lng: -46.6559,
    estimated_price: 28.5,
  };

  it('returns 401 without token and 401 for tampered JWT on POST /api/v1/match/request', async () => {
    const noAuth = await apiClient.post('/api/v1/match/request', tripPayload);
    expect(noAuth.status).toBe(401);

    const { token } = await loginAs('passenger@velo.com');
    const tampered = await apiClient.post('/api/v1/match/request', tripPayload, {
      headers: { Authorization: `Bearer ${token}bad` },
    });
    expect(tampered.status).toBe(401);
  });

  it('returns 403 when DRIVER attempts passenger-only POST /api/v1/match/request', async () => {
    const { token: driverToken } = await loginAs('driver@velo.com');
    const res = await apiClient.post('/api/v1/match/request', tripPayload, {
      headers: { Authorization: `Bearer ${driverToken}` },
    });
    expect(res.status).toBe(403);
  });

  it('executes full lifecycle: request -> accept -> arrive -> start -> complete + CAS 409', async () => {
    const { token: paxToken } = await loginAs('passenger@velo.com');
    const { token: drvToken } = await loginAs('driver@velo.com');
    const correlationId = generateCorrelationId();

    const created = await apiClient.post('/api/v1/match/request', tripPayload, {
      headers: { Authorization: `Bearer ${paxToken}`, 'X-Correlation-ID': correlationId },
    });
    expect(created.status).toBe(201);
    expect(created.headers['x-correlation-id']).toBe(correlationId);
    const tripId = created.data.id;

    // Passenger cannot accept
    const paxAccept = await apiClient.post(
      '/api/v1/match/accept',
      { tripId },
      { headers: { Authorization: `Bearer ${paxToken}` } },
    );
    expect(paxAccept.status).toBe(403);

    // Driver accepts
    const accepted = await apiClient.post(
      '/api/v1/match/accept',
      { tripId },
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(accepted.status).toBe(201);
    expect(accepted.data.status).toBe('MATCHED');

    // Duplicate accept blocked with 409 Conflict (CAS lock)
    const dupAccept = await apiClient.post(
      '/api/v1/match/accept',
      { tripId },
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(dupAccept.status).toBe(409);

    // Start before ARRIVED rejected with 400
    const earlyStart = await apiClient.patch(
      `/api/v1/match/trip/${tripId}/start`,
      {},
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(earlyStart.status).toBe(400);

    // Arrive -> Start -> Complete
    const arrived = await apiClient.patch(
      `/api/v1/match/trip/${tripId}/arrive`,
      {},
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(arrived.status).toBe(200);
    expect(arrived.data.status).toBe('ARRIVED');

    const started = await apiClient.patch(
      `/api/v1/match/trip/${tripId}/start`,
      {},
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(started.status).toBe(200);
    expect(started.data.status).toBe('IN_PROGRESS');

    const completed = await apiClient.patch(
      `/api/v1/match/trip/${tripId}/complete`,
      {},
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(completed.status).toBe(200);
    expect(completed.data.status).toBe('COMPLETED');
  });
});
