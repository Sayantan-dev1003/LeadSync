import { orchestrateImport } from '../services/importOrchestrator.service';
import { extractBatch } from '../services/aiExtractor.service';
import type { CRMRecord, RawRow, SSEEvent } from '../types';

jest.mock('../services/aiExtractor.service', () => ({
  extractBatch: jest.fn(),
  withRetry: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

jest.mock('../services/geminiToolOrchestrator.service', () => ({
  planMappingsWithTools: jest.fn(),
}));

const mockExtractBatch = extractBatch as jest.MockedFunction<typeof extractBatch>;

function makeRecord(email: string): CRMRecord {
  return {
    created_at: null,
    name: null,
    email,
    country_code: null,
    mobile_without_country_code: null,
    company: null,
    city: null,
    state: null,
    country: null,
    lead_owner: null,
    crm_status: null,
    crm_note: null,
    data_source: null,
    possession_time: null,
    description: null,
  };
}

describe('large CSV import pipeline', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it(
    'processes 5,001 synthetic rows in 251 batches without exceeding bounded concurrency or losing rows',
    async () => {
      const rowCount = 5001;
      const rows: RawRow[] = Array.from({ length: rowCount }, (_, index) => ({
        Email: `lead-${index}@example.com`,
      }));

      let activeBatches = 0;
      let maximumActiveBatches = 0;

      mockExtractBatch.mockImplementation(async (batch) => {
        activeBatches += 1;
        maximumActiveBatches = Math.max(maximumActiveBatches, activeBatches);

        // Yield to the event loop so overlapping batches can be observed.
        await new Promise((resolve) => setTimeout(resolve, 2));

        const records = batch.map((row) => makeRecord(String(row.Email)));
        activeBatches -= 1;
        return { records, skipped: [], failed: [] };
      });

      const events: SSEEvent[] = [];
      const result = await orchestrateImport(rows, (event) => events.push(event), {
        batchSize: 20,
        concurrency: 3,
        maxRetries: 1,
        skipToolMapping: true,
      });

      expect(mockExtractBatch).toHaveBeenCalledTimes(251);
      expect(maximumActiveBatches).toBe(3);
      expect(maximumActiveBatches).toBeLessThanOrEqual(3);
      expect(result.records).toHaveLength(rowCount);
      expect(result.skipped).toHaveLength(0);
      expect(result.failed).toHaveLength(0);

      const returnedEmails = result.records.map((record) => record.email);
      expect(new Set(returnedEmails).size).toBe(rowCount);
      expect(returnedEmails).toContain('lead-0@example.com');
      expect(returnedEmails).toContain('lead-5000@example.com');

      const progressEvents = events.filter((event) => event.type === 'progress');
      expect(progressEvents).toHaveLength(251);
      expect(progressEvents.every((event) => event.type === 'progress')).toBe(true);
    },
    20000
  );
});
