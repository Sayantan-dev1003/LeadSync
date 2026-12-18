import {
  LIVE_GEMINI_CASES,
  scoreLiveGeminiCase,
} from '../evaluation/liveGeminiEvaluation';
import type { CRMRecord } from '../types';

function record(overrides: Partial<CRMRecord> = {}): CRMRecord {
  return {
    created_at: null,
    name: null,
    email: null,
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
    ...overrides,
  };
}

describe('live Gemini evaluation fixtures and scoring', () => {
  it('uses synthetic fixtures and has no external customer data', () => {
    expect(LIVE_GEMINI_CASES).toHaveLength(3);
    for (const testCase of LIVE_GEMINI_CASES) {
      expect(testCase.rows).toHaveLength(1);
      expect(JSON.stringify(testCase.rows)).toContain('example.com');
      expect(testCase.headers.length).toBeGreaterThan(0);
    }
  });

  it('scores exact mappings and expected extracted fields correctly', () => {
    const testCase = LIVE_GEMINI_CASES[0];
    const actual = record({
      name: 'Aarav Mehta',
      email: 'aarav.mehta@example.com',
      mobile_without_country_code: '2025550100',
      company: 'Northstar Realty',
      city: 'Pune',
      crm_status: 'GOOD_LEAD_FOLLOW_UP',
    });

    const result = scoreLiveGeminiCase(
      testCase,
      testCase.expectedMappings,
      { records: [actual], skipped: [], failed: [] }
    );

    expect(result.passed).toBe(true);
    expect(result.correctMappings).toBe(testCase.expectedMappings.length);
    expect(result.correctFields).toBe(result.fieldChecks);
  });

  it('fails the score when a mapping or extracted value is incorrect', () => {
    const testCase = LIVE_GEMINI_CASES[0];
    const wrongMappings = testCase.expectedMappings.map((mapping, index) =>
      index === 0 ? { ...mapping, target: 'company' } : mapping
    );
    const result = scoreLiveGeminiCase(
      testCase,
      wrongMappings,
      {
        records: [record({ name: 'Incorrect Name' })],
        skipped: [],
        failed: [],
      }
    );

    expect(result.passed).toBe(false);
    expect(result.failureReasons.length).toBeGreaterThan(0);
  });

  it('counts missing extracted rows in the field-accuracy denominator', () => {
    const testCase = LIVE_GEMINI_CASES[0];
    const result = scoreLiveGeminiCase(
      testCase,
      testCase.expectedMappings,
      { records: [], skipped: [], failed: [] }
    );

    expect(result.fieldChecks).toBe(Object.keys(testCase.expectedRecords[0]).length);
    expect(result.correctFields).toBe(0);
    expect(result.passed).toBe(false);
  });
});
