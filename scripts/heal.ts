/**
 * Self-healing script.
 *
 * Usage:
 *   OPENAI_API_KEY=sk-... npx tsx scripts/heal.ts
 *
 * - When fixing a locator, prefer the most stable selector: \`data-testid\` > ARIA role > visible label/text > CSS class. Do not invent selectors absent from the DOM tree.
 */
import { execSync } from 'child_process';
import fs from 'fs';
import OpenAI from 'openai';
import path from 'path';
import logger from '../src/helpers/logger';
import type { HealingContext } from '../src/reporters/failure-reporter';

const FAILURES_PATH = 'test-results/failures.json';
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? 'gpt-5.6-sol';
const BASE_BRANCH = process.env.BASE_BRANCH ?? 'master';

// ─── Types ────────────────────────────────────────────────────────────────────

interface AiFix {
  filePath: string;
  newContent: string;
}

interface AiResponse {
  analysis: string;
  fixes: AiFix[];
}

// ─── AI ───────────────────────────────────────────────────────────────────────

async function callAi(context: HealingContext): Promise<AiResponse> {
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  const pageObjectsSection =
    context.pageObjects.length > 0
      ? context.pageObjects
          .map((po) => `### Page Object: ${po.filePath}\n\`\`\`typescript\n${po.source}\n\`\`\``)
          .join('\n\n')
      : '_No page objects found._';

  const domTreeSection = context.domTree
    ? `## Page DOM Tree at Failure\n\`\`\`json\n${JSON.stringify(context.domTree, null, 2)}\n\`\`\``
    : '';

  const prompt = `You are a Playwright test repair agent.

## STRICT RULES — READ BEFORE ANYTHING ELSE
- CRITICAL: When fixing a file (especially a page object, e.g. login.page.ts), preserve its ENTIRE existing structure. All imports, class inheritance (e.g. \`extends BasePage\`), constructor parameters, class properties, methods, and any unrelated locators or logic must remain byte-for-byte identical. ONLY change the single broken locator string or value. Do NOT rewrite, simplify, or restructure the file. Do NOT add new imports, methods, properties, or comments. The \`newContent\` must be a minimally-diffed version of the original source with only the failing locator or value corrected.
- Follow the Page Object Pattern: locators belong in page object files; assertions stay in test files — never add expect() to a page object.
- Fix only locators, text values, or selectors directly related to the reported error.
- If the DOM tree is provided, treat it as ground truth and update the test or page object to match it.
- If expected text in the test looks garbled or nonsensical, treat it as a test typo and replace it with the actual value from the DOM.
- If the assertion logic is incorrect (e.g. \`.not.toBeVisible()\` when the element is actually visible), correct the matcher or negation.
- CRITICAL — locator fix target: examine WHERE the failing locator is defined before deciding which file to change.
  - If the failing \`expect()\` obtains the locator directly from \`page\` (e.g. \`page.getByTestId(...)\, \`page.getByRole(...)\, \`page.locator(...)\'\`), the wrong value is in the TEST FILE — fix it there, do NOT touch any page object.
  - Only fix a page object when the failing locator is accessed through a page object property (e.g. \`pages.loginPage.emailInput\`\, \`this.submitButton\`). In that case fix the page object and do NOT touch the test file.
  - Prefer changing only the locator value: when possible, modify only the selector string or value and do NOT change the locator method. For example, if the code uses \`page.locator('label[for="displayNameLabel"]')\`, do not replace it with \`page.getByTestId(...)\` or \`page.getByRole(...)\`; preserve the original locator call and adjust only its argument(s) e.g. \`page.locator('label[for="proper value"]')\`.
  - CRITICAL — Page Object text constants used as expected values: When an \`expect()\` assertion passes a Page Object property as the expected value (e.g. \`toHaveText(pages.registerPage.backToHomeText)\`), that property is a text constant defined in the page object class. If the actual DOM text differs from the constant's value, fix the string value of that constant in the page object file. NEVER replace the Page Object property reference in the test with a hardcoded string literal — the test is correct, the constant's value in the page object is wrong.
  - Do not recommend running tests. Only provide code fixes.
  - Return ONLY valid JSON matching the schema at the end — no markdown, no explanation outside JSON.

## Failing Test Context

A test has failed. There are five possible root causes — identify which applies and fix it:

1. **Wrong locator in test file (*.spec.ts)**: A css-locator, test-id, or visible text of an element no longer matches because the UI of app was updated.
2. **Typo in test file (*.spec.ts)**: A wrong or garbled string in the test file (e.g. \`'Loginn'\` instead of \`'Login'\`) that doesn't match what the DOM actually shows.
3. **Wrong assertion logic**: The \`expect()\` matcher or \`.not\` negation is incorrect given what the page actually shows.
4. **Wrong locator in PageObject file (*.page.ts)**: A locator in a page object is wrong (bad selector, wrong \`data-testid\`, etc.) even though the element exists in the DOM. Fix the locator in the page object only — do NOT touch the test file.
5. **Typo in PageObject file (*.page.ts)**: The assertion passes a page object property as the expected value (e.g. \`toHaveText(pages.registerPage.backToHomeText)\`) and the string assigned to that constant in the page object is wrong or misspelled. Fix the constant's value in the page object — NEVER replace the property reference in the test with a hardcoded string.

${domTreeSection}

## Failing Test: ${context.testFile} (line ${context.testLine})
\`\`\`typescript
${context.testSource}
\`\`\`

${pageObjectsSection}

## Error
\`\`\`
${context.errorMessage}
${context.errorLine}
\`\`\`

## Response Schema
Return ONLY valid JSON — no markdown, no explanation outside JSON:

{
  "analysis": "<one sentence: what the root cause was and what was corrected>",
  "fixes": [
    { "filePath": "<relative path>", "newContent": "<full corrected file content as a string>" }
  ]
}`;

  const response = await client.chat.completions.create({
    model: OPENAI_MODEL, // 1. Model used for generating fixes
    response_format: { type: 'json_object' }, // 2. Expecting LLM response to be a JSON object
    messages: [{ role: 'user', content: prompt }], // 3. Providing previously created prompt to the LLM
  });

  const content = response.choices[0]?.message?.content;
  if (!content) throw new Error('AI returned an empty response');

  return JSON.parse(content) as AiResponse;
}

function applyFixes(fixes: AiFix[]): string[] {
  // Deduplicate by filePath - last entry wins.
  const deduped = new Map<string, AiFix>();
  for (const fix of fixes) {
    deduped.set(fix.filePath, fix);
  }

  const changed: string[] = [];
  for (const [relativePath, fix] of deduped) {
    const absPath = path.resolve(process.cwd(), relativePath);
    if (!fs.existsSync(absPath)) {
      logger.warn({ file: relativePath }, 'Skipping unknown file');
      continue;
    }
    fs.writeFileSync(absPath, fix.newContent, 'utf-8');
    logger.info({ file: relativePath }, 'Fixed');
    changed.push(relativePath);
  }
  return changed;
}

function lintFixes(changedFiles: string[]): boolean {
  const tsFiles = changedFiles.filter((f) => f.endsWith('.ts'));
  if (tsFiles.length === 0) return true;

  const fileArgs = tsFiles.map((f) => `"${f}"`).join(' ');
  logger.info({ files: tsFiles }, 'Linting fixed files');
  try {
    execSync(`npx eslint --fix ${fileArgs}`, { stdio: 'inherit' });
    logger.info('Lint passed');
    return true;
  } catch {
    logger.warn('Lint failed on fixed files - skipping commit');
    return false;
  }
}

function verifyFixes(testFiles: string[]): boolean {
  const unique = [...new Set(testFiles)];
  const fileArgs = unique.map((f) => `"${f}"`).join(' ');
  logger.info({ files: unique }, 'Verifying fixes');
  try {
    execSync(`npx playwright test ${fileArgs} --reporter=line`, { stdio: 'inherit' });
    logger.info('────────────────────────────────────────────────────────────');
    logger.info('Verification passed - all fixed tests are green!');
    logger.info('────────────────────────────────────────────────────────────');
    return true;
  } catch {
    logger.warn('Verification failed - tests still failing, skipping commit');
    return false;
  }
}

function exec(cmd: string): void {
  execSync(cmd, { stdio: 'inherit' });
}

function createHealBranch(): string {
  logger.info('Creating heal branch');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const branch = `fix/self-heal-${timestamp}`;
  exec(`git checkout -b ${branch}`);
  logger.info({ branch }, 'Heal branch created');
  return branch;
}

function commitAndPush(changedFiles: string[], branch: string): boolean {
  logger.info({ branch, files: changedFiles }, 'Committing and pushing changes');
  const quoted = changedFiles.map((f) => `"${f}"`).join(' ');
  logger.info({ files: changedFiles }, 'Staging files for commit');
  exec(`git add ${quoted}`);

  // git diff --cached --quiet exits 0 when nothing is staged, 1 when there are staged changes.
  try {
    execSync('git diff --cached --quiet', { stdio: 'pipe' });
    logger.info('No staged changes - files already match the committed state');
    return false;
  } catch {
    // staged changes exist - proceed
  }

  exec(`git commit -m "fix(self-heal): auto-fix failing tests"`);
  exec(`git push origin ${branch}`);
  return true;
}

async function createPullRequest(branch: string, analyses: string[]): Promise<void> {
  logger.info({ branch }, 'Changes pushed - creating pull request');
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;

  if (!token || !repo) {
    logger.warn('Skipping PR creation - GITHUB_TOKEN or GITHUB_REPOSITORY not set');
    return;
  }

  const [owner, repoName] = repo.split('/');
  const body = [
    '## Self-Healing Fixes',
    '',
    'The following UI changes were detected and automatically fixed:',
    '',
    ...analyses.map((a, i) => `- **Fix ${i + 1}:** ${a}`),
    '',
    '_This PR was automatically generated by the self-healing layer. Please review the changes before merging._',
  ].join('\n');

  const response = await fetch(`https://api.github.com/repos/${owner}/${repoName}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      title: 'fix(self-heal): auto-fix failing tests',
      head: branch,
      base: BASE_BRANCH,
      body,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Failed to create PR (HTTP ${response.status}): ${errText}`);
  }

  const pr = (await response.json()) as { html_url: string; number: number };
  logger.info({ prNumber: pr.number, url: pr.html_url }, 'PR created');
}

// ─── Entry point ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (!fs.existsSync(FAILURES_PATH)) {
    logger.info('No failures.json found - nothing to heal');
    return;
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY environment variable is required.');
  }

  const contexts = JSON.parse(fs.readFileSync(FAILURES_PATH, 'utf-8')) as HealingContext[];

  if (contexts.length === 0) {
    logger.info('failures.json is empty - nothing to heal');
    return;
  }

  const allFixes: AiFix[] = [];
  const analyses: string[] = [];
  const failingTestFiles = contexts.map((ctx) => ctx.testFile);
  let allAnalysesSucceeded = true;

  // In-memory cache tracking the latest patched content per file path.
  // Seeded from the snapshots in failures.json so the first AI call for each
  // file sees the same source that existed during the failing test run.
  const fileCache = new Map<string, string>();
  for (const ctx of contexts) {
    if (!fileCache.has(ctx.testFile)) fileCache.set(ctx.testFile, ctx.testSource);
    for (const po of ctx.pageObjects) {
      if (!fileCache.has(po.filePath)) fileCache.set(po.filePath, po.source);
    }
  }

  logger.info({ count: contexts.length }, 'Processing failures');
  const healingStartedAt = performance.now();
  for (const ctx of contexts) {
    logger.info({ test: ctx.testTitle }, 'Analyzing test');
    const analysisStartedAt = performance.now();
    try {
      // Build a context that reflects any fixes already applied to this file
      // (or its page objects) by earlier iterations of this loop, so that
      // multiple failing tests in the same file are all repaired rather than
      // only the last one.
      const patchedCtx: HealingContext = {
        ...ctx,
        testSource: fileCache.get(ctx.testFile) ?? ctx.testSource,
        pageObjects: ctx.pageObjects.map((po) => ({
          ...po,
          source: fileCache.get(po.filePath) ?? po.source,
        })),
      };
      const result = await callAi(patchedCtx);
      logger.info({ analysis: result.analysis }, 'AI analysis complete');
      // Update the cache immediately so subsequent failures in the same file
      // receive the already-patched content as their context.
      for (const fix of result.fixes) {
        fileCache.set(fix.filePath, fix.newContent);
      }
      allFixes.push(...result.fixes);
      analyses.push(result.analysis);
      logger.info(
        { test: ctx.testTitle, durationMs: Math.round(performance.now() - analysisStartedAt) },
        'Analysis duration'
      );
    } catch (err) {
      logger.error({ test: ctx.testTitle, err }, 'AI call failed');
      allAnalysesSucceeded = false;
    }
  }

  const healingDurationMs = Math.round(performance.now() - healingStartedAt);
  logger.info(
    { durationMs: healingDurationMs, durationSeconds: (healingDurationMs / 1000).toFixed(2) },
    'Total failure analysis duration'
  );

  if (!allAnalysesSucceeded) {
    logger.warn('Some AI analyses failed - skipping verification and commit');
    return;
  }

  if (allFixes.length === 0) {
    logger.warn('AI returned no fixes - no changes applied');
    return;
  }
  logger.info({ count: allFixes.length }, 'AI returned fixes - applying changes');

  const changedFiles = applyFixes(allFixes);
  if (changedFiles.length === 0) {
    logger.warn('No files were updated');
    return;
  }
  logger.info({ count: changedFiles.length, files: changedFiles }, 'Files updated successfully');
  for (const filePath of changedFiles) {
    const absPath = path.resolve(process.cwd(), filePath);
    const source = fs.readFileSync(absPath, 'utf-8');
    logger.info({ file: filePath }, 'Changed file source');
    process.stdout.write(source + '\n');
  }

  if (!lintFixes(changedFiles)) {
    return;
  }

  if (!verifyFixes(failingTestFiles)) {
    return;
  }

  const branch = createHealBranch();

  const committed = commitAndPush(changedFiles, branch);
  if (!committed) {
    logger.warn('Nothing committed - skipping PR creation');
    return;
  }

  await createPullRequest(branch, analyses);

  logger.info('────────────────────────────────────────────────────────────');
  logger.info('Self-healing process complete!');
  logger.info('────────────────────────────────────────────────────────────');
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal error');
  process.exit(1);
});
