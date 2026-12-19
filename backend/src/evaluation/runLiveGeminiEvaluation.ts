import 'dotenv/config';
import { runLiveGeminiEvaluation, LIVE_GEMINI_CASES } from './liveGeminiEvaluation';

async function main(): Promise<void> {
  // Explicit opt-in prevents accidental API calls from ordinary CI/test commands.
  if (!process.argv.includes('--live')) {
    throw new Error('Live API calls are disabled by default. Re-run with the explicit --live flag.');
  }
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('Set GEMINI_API_KEY before running the live Gemini evaluation.');
  }

  const limitArgument = process.argv.find((argument) => argument.startsWith('--limit='));
  const limit = limitArgument ? Number(limitArgument.split('=')[1]) : LIVE_GEMINI_CASES.length;
  const report = await runLiveGeminiEvaluation(limit);

  // Report fixture IDs and aggregate metrics only; never print row values or credentials.
  console.log(JSON.stringify(report, null, 2));
  if (report.failedCases > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown live evaluation error';
  console.error(message);
  process.exitCode = 1;
});
