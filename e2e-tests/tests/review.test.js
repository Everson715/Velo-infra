const crypto = require('node:crypto');
const { apiClient, generateCorrelationId, loginAs } = require('../utils/apiClient');

describe('API Gateway E2E: Review & Rating Service (RS256 JWKS + RBAC + IDOR)', () => {
  it('rejects unauthenticated and unsigned base64 tokens with 401', async () => {
    const tripId = crypto.randomUUID();
    const ratedId = crypto.randomUUID();

    const noAuth = await apiClient.post('/api/v1/reviews', {
      trip_id: tripId,
      rated_id: ratedId,
      rating: 5,
    });
    expect(noAuth.status).toBe(401);

    const fakeToken = Buffer.from(JSON.stringify({ sub: ratedId, role: 'PASSENGER' })).toString('base64');
    const fakeRes = await apiClient.post(
      '/api/v1/reviews',
      { trip_id: tripId, rated_id: ratedId, rating: 5 },
      { headers: { Authorization: `Bearer ${fakeToken}` } },
    );
    expect(fakeRes.status).toBe(401);
  });

  it('creates review, queries rating, blocks IDOR report (403), and enforces ADMIN resolve', async () => {
    const { token: paxToken } = await loginAs('passenger@velo.com');
    const { token: drvToken, user: drvUser } = await loginAs('driver@velo.com');
    const { token: admToken } = await loginAs('admin@velo.com');
    const correlationId = generateCorrelationId();

    const created = await apiClient.post(
      '/api/v1/reviews',
      {
        trip_id: crypto.randomUUID(),
        rated_id: drvUser.id,
        rating: 5,
        comment: 'Great E2E ride!',
      },
      { headers: { Authorization: `Bearer ${paxToken}`, 'X-Correlation-ID': correlationId } },
    );
    expect(created.status).toBe(201);
    expect(created.headers['x-correlation-id']).toBe(correlationId);
    const reviewId = created.data.id;

    const ratingRes = await apiClient.get(`/api/v1/reviews/drivers/${drvUser.id}/rating`, {
      headers: { Authorization: `Bearer ${paxToken}` },
    });
    expect(ratingRes.status).toBe(200);
    expect(ratingRes.data.total_reviews).toBeGreaterThanOrEqual(1);

    // IDOR: passenger (rater, not rated) cannot report
    const idorReport = await apiClient.post(
      `/api/v1/reviews/${reviewId}/report`,
      { reason: 'IDOR attempt' },
      { headers: { Authorization: `Bearer ${paxToken}` } },
    );
    expect(idorReport.status).toBe(403);

    // Rated driver can report
    const reportRes = await apiClient.post(
      `/api/v1/reviews/${reviewId}/report`,
      { reason: 'Testing report flow' },
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(reportRes.status).toBe(201);
    const reportId = reportRes.data.id;

    // Non-admin cannot resolve report
    const drvResolve = await apiClient.patch(
      `/api/v1/reviews/reports/${reportId}/resolve`,
      { moderator_note: 'Unauthorized' },
      { headers: { Authorization: `Bearer ${drvToken}` } },
    );
    expect(drvResolve.status).toBe(403);

    // Admin resolves report
    const admResolve = await apiClient.patch(
      `/api/v1/reviews/reports/${reportId}/resolve`,
      { moderator_note: 'Resolved in E2E', hide_review: true },
      { headers: { Authorization: `Bearer ${admToken}` } },
    );
    expect(admResolve.status).toBe(200);
    expect(admResolve.data.status).toBe('RESOLVED');
  });
});
