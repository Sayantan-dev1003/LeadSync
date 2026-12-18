import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import { PendingImportStatus } from '@prisma/client';
import prisma from '../lib/prisma';
import importsRouter from '../routes/imports.route';
import { cleanupExpiredPendingImports } from '../services/retention.service';

const enabled = process.env.RUN_POSTGRES_INTEGRATION === 'true';
const postgresDescribe = enabled ? describe : describe.skip;

postgresDescribe('PostgreSQL import integrity integration', () => {
  let server: Server | undefined;
  let baseUrl: string;
  let filenamePrefix: string;

  const ownerEmail = 'leadsync-ci-owner@example.test';
  const ownerGoogleSub = 'leadsync-ci-owner-sub';

  const makeRecord = (email: string) => ({
    created_at: '2026-01-01T00:00:00.000Z',
    name: 'Synthetic Integration Lead',
    email,
    country_code: '+1',
    mobile_without_country_code: '2025550100',
    company: 'Example Test Company',
    city: 'Test City',
    state: null,
    country: 'US',
    lead_owner: null,
    crm_status: 'GOOD_LEAD_FOLLOW_UP',
    crm_note: null,
    data_source: null,
    possession_time: null,
    description: null,
  });

  async function createPending(options: {
    status?: PendingImportStatus;
    expiresAt?: Date;
    createdAt?: Date;
    email?: string;
  } = {}) {
    return prisma.pendingImport.create({
      data: {
        filename: `${filenamePrefix}${randomUUID()}.csv`,
        userId: ownerGoogleSub,
        totalRows: 1,
        status: options.status ?? 'PENDING',
        records: [makeRecord(options.email ?? 'lead@example.com')],
        skipped: [{ row: { email: 'skipped@example.com' }, reason: 'synthetic fixture' }],
        failed: [],
        expiresAt: options.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000),
        ...(options.createdAt ? { createdAt: options.createdAt } : {}),
      },
    });
  }

  async function post(path: string): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  }

  beforeAll(async () => {
    const rawDatabaseUrl = process.env.DATABASE_URL;
    if (!rawDatabaseUrl) {
      throw new Error('DATABASE_URL is required for PostgreSQL integration tests.');
    }

    // Hard safety guard: only the dedicated disposable CI/test database is allowed.
    const databaseUrl = new URL(rawDatabaseUrl);
    const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
    if (
      databaseName !== 'leadsync_test' ||
      !['localhost', '127.0.0.1'].includes(databaseUrl.hostname)
    ) {
      throw new Error(
        'Refusing PostgreSQL integration tests: DATABASE_URL must target localhost/127.0.0.1 and the dedicated leadsync_test database.'
      );
    }

    process.env.OWNER_GOOGLE_EMAIL = ownerEmail;
    process.env.OWNER_GOOGLE_SUB = ownerGoogleSub;
    await prisma.$connect();

    // The retention service intentionally sweeps every expired/rejected row.
    // Refuse to run if the disposable database is not empty before this suite.
    const existingCounts = await Promise.all([
      prisma.pendingImport.count(),
      prisma.import.count(),
      prisma.lead.count(),
      prisma.skippedRow.count(),
      prisma.session.count(),
      prisma.oAuthState.count(),
    ]);
    if (existingCounts.some((count) => count !== 0)) {
      throw new Error(
        'Refusing PostgreSQL integration tests: leadsync_test must be empty before the suite starts.'
      );
    }

    filenamePrefix = `it-${randomUUID()}-`;

    // The integration suite targets PostgreSQL transaction semantics, not
    // cookie/OAuth behavior (covered independently by auth.test.ts). Inject a
    // synthetic owner principal only inside this ephemeral loopback test server.
    const testOwnerPrincipal: RequestHandler = (req, _res, next) => {
      req.user = {
        id: ownerGoogleSub,
        role: 'owner',
        email: ownerEmail,
        name: 'Synthetic CI Owner',
      };
      next();
    };

    const app = express();
    app.use('/api/imports', testOwnerPrincipal, importsRouter);
    server = await new Promise<Server>((resolve, reject) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
      instance.on('error', reject);
    });

    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/api/imports`;
  });

  afterEach(async () => {
    if (!filenamePrefix) return;
    await prisma.pendingImport.deleteMany({
      where: { filename: { startsWith: filenamePrefix } },
    });
    await prisma.import.deleteMany({
      where: { filename: { startsWith: filenamePrefix } },
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await prisma.$disconnect();
  });

  it('allows only one committed import when ten approval requests race', async () => {
    const pending = await createPending();
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post(`/${pending.id}/approve`))
    );

    expect(responses.some((response) => response.status === 200)).toBe(true);
    expect(responses.every((response) => [200, 400, 409].includes(response.status))).toBe(true);

    const refreshed = await prisma.pendingImport.findUnique({ where: { id: pending.id } });
    expect(refreshed?.status).toBe('APPROVED');
    expect(refreshed?.committedImportId).toBeTruthy();
    expect(refreshed?.records).toEqual([]);
    expect(refreshed?.skipped).toEqual([]);
    expect(refreshed?.failed).toEqual([]);

    const imports = await prisma.import.findMany({
      where: { filename: pending.filename },
      include: { leads: true, skippedRows: true },
    });
    expect(imports).toHaveLength(1);
    expect(imports[0].leads).toHaveLength(1);
    expect(imports[0].skippedRows).toHaveLength(1);
    expect(imports[0].id).toBe(refreshed?.committedImportId);
  }, 20000);

  it('keeps approval and rejection mutually exclusive under concurrent requests', async () => {
    const pending = await createPending();
    const [approval, rejection] = await Promise.all([
      post(`/${pending.id}/approve`),
      post(`/${pending.id}/reject`),
    ]);

    expect([200, 400, 409, 500]).toContain(approval.status);
    expect([200, 400, 409, 500]).toContain(rejection.status);

    const refreshed = await prisma.pendingImport.findUnique({ where: { id: pending.id } });
    expect(['APPROVED', 'REJECTED']).toContain(refreshed?.status);
    expect(refreshed?.records).toEqual([]);
    expect(refreshed?.skipped).toEqual([]);
    expect(refreshed?.failed).toEqual([]);

    const imports = await prisma.import.findMany({ where: { filename: pending.filename } });
    const leadCount = await prisma.lead.count({
      where: { import: { filename: pending.filename } },
    });

    if (refreshed?.status === 'APPROVED') {
      expect(imports).toHaveLength(1);
      expect(leadCount).toBe(1);
      expect(refreshed.committedImportId).toBe(imports[0].id);
    } else {
      expect(imports).toHaveLength(0);
      expect(leadCount).toBe(0);
      expect(refreshed?.committedImportId).toBeNull();
    }
  }, 20000);

  it('rolls back the whole approval transaction if PostgreSQL rejects a lead insert', async () => {
    const pending = await createPending({ email: 'rollback-fixture@example.com' });

    // Test-only trigger rejects one fixed synthetic email. SQL identifiers and
    // statements are static; no user-controlled values are interpolated.
    await prisma.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS leadsync_integration_fail_specific_email_trigger ON leads'
    );
    await prisma.$executeRawUnsafe(
      'DROP FUNCTION IF EXISTS leadsync_integration_fail_specific_email()'
    );
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION leadsync_integration_fail_specific_email()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.email = 'rollback-fixture@example.com' THEN
          RAISE EXCEPTION 'intentional integration-test failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER leadsync_integration_fail_specific_email_trigger
      BEFORE INSERT ON leads
      FOR EACH ROW EXECUTE FUNCTION leadsync_integration_fail_specific_email()
    `);

    try {
      const response = await post(`/${pending.id}/approve`);
      expect(response.status).toBe(500);

      const refreshed = await prisma.pendingImport.findUnique({ where: { id: pending.id } });
      expect(refreshed?.status).toBe('PENDING');
      expect(refreshed?.committedImportId).toBeNull();
      expect(refreshed?.records).toHaveLength(1);

      const imports = await prisma.import.findMany({ where: { filename: pending.filename } });
      expect(imports).toHaveLength(0);
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS leadsync_integration_fail_specific_email_trigger ON leads'
      );
      await prisma.$executeRawUnsafe(
        'DROP FUNCTION IF EXISTS leadsync_integration_fail_specific_email()'
      );
    }
  }, 20000);

  it('purges expired and rejected staged data without touching approved records', async () => {
    const expired = await createPending({ expiresAt: new Date(Date.now() - 60 * 1000) });
    const rejected = await createPending({ status: 'REJECTED' });
    const approved = await createPending({ status: 'APPROVED' });

    const oldCreatedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const oldExpired = await createPending({
      status: 'EXPIRED',
      expiresAt: oldCreatedAt,
      createdAt: oldCreatedAt,
    });

    const result = await cleanupExpiredPendingImports(30);

    const [expiredAfter, rejectedAfter, approvedAfter, oldExpiredAfter] = await Promise.all([
      prisma.pendingImport.findUnique({ where: { id: expired.id } }),
      prisma.pendingImport.findUnique({ where: { id: rejected.id } }),
      prisma.pendingImport.findUnique({ where: { id: approved.id } }),
      prisma.pendingImport.findUnique({ where: { id: oldExpired.id } }),
    ]);

    expect(result.expiredMarked).toBeGreaterThanOrEqual(1);
    expect(result.piiPurged).toBeGreaterThanOrEqual(1);
    expect(result.deletedOldImports).toBeGreaterThanOrEqual(1);
    expect(expiredAfter?.status).toBe('EXPIRED');
    expect(expiredAfter?.records).toEqual([]);
    expect(expiredAfter?.skipped).toEqual([]);
    expect(expiredAfter?.failed).toEqual([]);
    expect(rejectedAfter?.status).toBe('REJECTED');
    expect(rejectedAfter?.records).toEqual([]);
    expect(rejectedAfter?.skipped).toEqual([]);
    expect(rejectedAfter?.failed).toEqual([]);
    expect(approvedAfter?.status).toBe('APPROVED');
    expect(approvedAfter?.records).toHaveLength(1);
    expect(oldExpiredAfter).toBeNull();
  }, 20000);
});
