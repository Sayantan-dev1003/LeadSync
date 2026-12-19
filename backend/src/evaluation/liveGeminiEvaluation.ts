import { performance } from 'perf_hooks';
import type { CRMRecord, RawRow } from '../types';
import type { ValidatedMappingPlan } from '../services/geminiToolOrchestrator.service';
import { extractBatch } from '../services/aiExtractor.service';
import { planMappingsWithTools } from '../services/geminiToolOrchestrator.service';

export interface LiveGeminiCase {
  id: string;
  description: string;
  headers: string[];
  rows: RawRow[];
  expectedMappings: Array<{ source: string; target: string }>;
  expectedRecords: Array<Partial<CRMRecord>>;
}

export const LIVE_GEMINI_CASES: LiveGeminiCase[] = [
  {
    id: 'LIVE-CSV-01',
    description: 'Natural-language CRM headers and standard US contact data',
    headers: ['Customer Name', 'Email Address', 'Mobile Number', 'Company', 'City', 'Lead Status'],
    rows: [{
      'Customer Name': 'Aarav Mehta',
      'Email Address': 'aarav.mehta@example.com',
      'Mobile Number': '+1 202-555-0100',
      Company: 'Northstar Realty',
      City: 'Pune',
      'Lead Status': 'Interested',
    }],
    expectedMappings: [
      { source: 'Customer Name', target: 'name' },
      { source: 'Email Address', target: 'email' },
      { source: 'Mobile Number', target: 'mobile_without_country_code' },
      { source: 'Company', target: 'company' },
      { source: 'City', target: 'city' },
      { source: 'Lead Status', target: 'crm_status' },
    ],
    expectedRecords: [{
      name: 'Aarav Mehta',
      email: 'aarav.mehta@example.com',
      mobile_without_country_code: '2025550100',
      company: 'Northstar Realty',
      city: 'Pune',
      crm_status: 'GOOD_LEAD_FOLLOW_UP',
    }],
  },
  {
    id: 'LIVE-CSV-02',
    description: 'Abbreviated and misspelled headers requiring mapping examples',
    headers: ['Cust_Name', 'Mob_No', 'Emal', 'Org', 'Town', 'staus'],
    rows: [{
      Cust_Name: 'Mira Shah',
      Mob_No: '+1 202-555-0101',
      Emal: 'mira.shah@example.com',
      Org: 'Pioneer Homes',
      Town: 'Austin',
      staus: 'No Answer',
    }],
    expectedMappings: [
      { source: 'Cust_Name', target: 'name' },
      { source: 'Mob_No', target: 'mobile_without_country_code' },
      { source: 'Emal', target: 'email' },
      { source: 'Org', target: 'company' },
      { source: 'Town', target: 'city' },
      { source: 'staus', target: 'crm_status' },
    ],
    expectedRecords: [{
      name: 'Mira Shah',
      email: 'mira.shah@example.com',
      mobile_without_country_code: '2025550101',
      company: 'Pioneer Homes',
      city: 'Austin',
      crm_status: 'DID_NOT_CONNECT',
    }],
  },
  {
    id: 'LIVE-CSV-03',
    description: 'Alternative contact labels and status normalization',
    headers: ['Full Name', 'Cell Phone', 'Email ID', 'Organization', 'Town', 'Status'],
    rows: [{
      'Full Name': 'Kabir Rao',
      'Cell Phone': '+1 202-555-0102',
      'Email ID': 'kabir.rao@example.com',
      Organization: 'Summit Estates',
      Town: 'Denver',
      Status: 'Not Interested',
    }],
    expectedMappings: [
      { source: 'Full Name', target: 'name' },
      { source: 'Cell Phone', target: 'mobile_without_country_code' },
      { source: 'Email ID', target: 'email' },
      { source: 'Organization', target: 'company' },
      { source: 'Town', target: 'city' },
      { source: 'Status', target: 'crm_status' },
    ],
    expectedRecords: [{
      name: 'Kabir Rao',
      email: 'kabir.rao@example.com',
      mobile_without_country_code: '2025550102',
      company: 'Summit Estates',
      city: 'Denver',
      crm_status: 'BAD_LEAD',
    }],
  },
];

export interface LiveGeminiCaseResult {
  id: string;
  passed: boolean;
  mappingChecks: number;
  correctMappings: number;
  fieldChecks: number;
  correctFields: number;
  extractedRows: number;
  failedRows: number;
  skippedRows: number;
  durationMs: number;
  failureReasons: string[];
}

export interface LiveGeminiEvaluationReport {
  mode: 'live-gemini';
  model: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  mappingAccuracyPercent: number;
  fieldAccuracyPercent: number;
  rowExtractionRatePercent: number;
  totalDurationMs: number;
  results: LiveGeminiCaseResult[];
}

function normalized(value: unknown, key: keyof CRMRecord): string {
  if (value === null || value === undefined) return '';
  const stringValue = String(value).trim();
  if (key === 'mobile_without_country_code') return stringValue.replace(/\D/g, '');
  return stringValue.toLowerCase();
}

/** Pure scoring helper used by deterministic tests; it never contacts Gemini. */
export function scoreLiveGeminiCase(
  testCase: LiveGeminiCase,
  actualMappings: Array<{ source: string; target: string }>,
  extraction: {
    records: CRMRecord[];
    skipped: unknown[];
    failed: unknown[];
  }
): Omit<LiveGeminiCaseResult, 'durationMs'> {
  const mappingMap = new Map(
    actualMappings.map((mapping) => [mapping.source.trim().toLowerCase(), mapping.target])
  );
  const correctMappings = testCase.expectedMappings.filter(
    (expected) =>
      mappingMap.get(expected.source.trim().toLowerCase()) === expected.target
  ).length;

  let fieldChecks = 0;
  let correctFields = 0;

  for (const [index, expected] of testCase.expectedRecords.entries()) {
    const actual = extraction.records[index];
    for (const key of Object.keys(expected) as Array<keyof CRMRecord>) {
      // Missing rows count as incorrect predictions instead of disappearing
      // from the field-accuracy denominator.
      fieldChecks += 1;
      if (actual && normalized(actual[key], key) === normalized(expected[key], key)) {
        correctFields += 1;
      }
    }
  }

  const extractedRows = extraction.records.length;
  const failedRows = extraction.failed.length;
  const skippedRows = extraction.skipped.length;
  const allExpectedRowsExtracted = extractedRows === testCase.expectedRecords.length &&
    failedRows === 0 && skippedRows === 0;
  const exactMappingSet = actualMappings.length === testCase.expectedMappings.length;
  const passed = exactMappingSet &&
    correctMappings === testCase.expectedMappings.length &&
    correctFields === fieldChecks && fieldChecks > 0 && allExpectedRowsExtracted;

  return {
    id: testCase.id,
    passed,
    mappingChecks: testCase.expectedMappings.length,
    correctMappings,
    fieldChecks,
    correctFields,
    extractedRows,
    failedRows,
    skippedRows,
    failureReasons: [
      ...(correctMappings !== testCase.expectedMappings.length || !exactMappingSet
        ? ['Expected source-to-CRM mappings did not match exactly (missing or unexpected mappings).']
        : []),
      ...(correctFields !== fieldChecks ? ['One or more extracted fields differed from the labelled fixture.'] : []),
      ...(!allExpectedRowsExtracted ? ['Expected rows were skipped, failed, or not returned.'] : []),
    ],
  };
}

/**
 * Runs only against synthetic, repository-owned fixtures. It performs no database
 * writes and executes sequentially to keep API usage bounded and predictable.
 */
export async function runLiveGeminiEvaluation(
  limit: number = LIVE_GEMINI_CASES.length
): Promise<LiveGeminiEvaluationReport> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is required for live Gemini evaluation.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > LIVE_GEMINI_CASES.length) {
    throw new Error(`limit must be an integer between 1 and ${LIVE_GEMINI_CASES.length}.`);
  }

  const startedAt = performance.now();
  const selectedCases = LIVE_GEMINI_CASES.slice(0, limit);
  const results: LiveGeminiCaseResult[] = [];

  for (const testCase of selectedCases) {
    const caseStartedAt = performance.now();
    const failureReasons: string[] = [];
    let mappingPlan: ValidatedMappingPlan | null = null;
    let actualMappings: Array<{ source: string; target: string }> = [];
    let records: CRMRecord[] = [];
    let skipped: unknown[] = [];
    let failed: unknown[] = [];

    try {
      const mappingResult = await planMappingsWithTools(testCase.headers, {
        correlationId: `live-eval-${testCase.id}`,
        importId: `live-eval-${testCase.id}`,
      });
      mappingPlan = mappingResult.plan;
      actualMappings = mappingPlan?.mappings ?? [];
      if (mappingResult.fallbackOccurred || !mappingPlan) {
        failureReasons.push('Gemini mapping planner used fallback or did not return a validated plan.');
      }
    } catch (error) {
      failureReasons.push('Mapping planner failed; inspect sanitized server-side diagnostics.');
    }

    try {
      const extraction = await extractBatch(testCase.rows, mappingPlan);
      records = extraction.records;
      skipped = extraction.skipped;
      failed = extraction.failed;
    } catch (error) {
      failureReasons.push('Batch extraction failed; inspect sanitized server-side diagnostics.');
    }

    const scored = scoreLiveGeminiCase(testCase, actualMappings, { records, skipped, failed });
    results.push({
      ...scored,
      durationMs: Math.round(performance.now() - caseStartedAt),
      failureReasons: [...failureReasons, ...scored.failureReasons],
    });
  }

  const totalMappingChecks = results.reduce((sum, result) => sum + result.mappingChecks, 0);
  const correctMappings = results.reduce((sum, result) => sum + result.correctMappings, 0);
  const totalFieldChecks = results.reduce((sum, result) => sum + result.fieldChecks, 0);
  const correctFields = results.reduce((sum, result) => sum + result.correctFields, 0);
  const expectedRows = selectedCases.reduce((sum, testCase) => sum + testCase.expectedRecords.length, 0);
  const extractedRows = results.reduce(
    (sum, result, index) => sum + Math.min(result.extractedRows, selectedCases[index].expectedRecords.length),
    0
  );

  return {
    mode: 'live-gemini',
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    totalCases: results.length,
    passedCases: results.filter((result) => result.passed).length,
    failedCases: results.filter((result) => !result.passed).length,
    mappingAccuracyPercent: totalMappingChecks
      ? Number(((correctMappings / totalMappingChecks) * 100).toFixed(1))
      : 0,
    fieldAccuracyPercent: totalFieldChecks
      ? Number(((correctFields / totalFieldChecks) * 100).toFixed(1))
      : 0,
    rowExtractionRatePercent: expectedRows
      ? Number(((extractedRows / expectedRows) * 100).toFixed(1))
      : 0,
    totalDurationMs: Math.round(performance.now() - startedAt),
    results,
  };
}
