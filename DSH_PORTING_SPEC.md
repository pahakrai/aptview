# aigov → DeepSeek Harness Plugin — Porting Spec

Precise reimplementation spec produced from reading the actual TypeScript sources.
Only facts present in the code are reported. Files covered:

1. `apps/backend/src/modules/reviews/review.graph.ts`
2. `apps/backend/src/modules/reviews/review.processor.ts`
3. `apps/backend/src/modules/reviews/review-commenter.ts`
4. `apps/backend/src/modules/audits/llm-deepseek.ts`
5. `apps/backend/src/modules/audits/audit.processor.ts`
6. `apps/backend/src/modules/experiments/experiment-stats.ts`
7. `apps/backend/src/modules/experiments/eval-metrics.ts`
8. `apps/backend/src/modules/experiments/experiment-ranking.ts`
9. `apps/backend/src/modules/experiments/promotions.service.ts`
10. `apps/backend/src/modules/experiments/benchmarks.processor.ts`

Supporting files also read (referenced by the ten above; needed for exact formulas):

- `apps/backend/src/modules/audits/compliance.ts` (`clampScore`, `toVerdict`, `extractJsonObject`, `parseComplianceJson`, `scoreGuidelines`)
- `apps/backend/src/modules/audits/diff-parser.ts` (`extractChangedFilePaths`, `formatChangedFilesForPrompt`)
- `apps/backend/src/modules/audits/audit-persistence.ts` (`persistAudit`)
- `apps/backend/src/modules/experiments/experiments.service.ts` (`resolveArm`, `recordRun`, `getReport`, `runBenchmarkJob`, `getBenchmarkReport`, `create`, constants)
- `libs/shared-types/src/index.ts` (enums/types: `AuditVerdict`, `AuditEngine`, `PromptVariant`, `MetricsWeights`, `ReviewDecisionAction`, `AuditStrategy`, `MODEL_CATALOG`)

---

## 1. `review.graph.ts` — LangGraph state graph

### 1.1 State shape (`Annotation.Root`, name `ReviewState`)

| Field | Type | Default | Notes |
|---|---|---|---|
| `prNumber` | number | `0` | |
| `prTitle` | string | `''` | |
| `commitSha` | string | `''` | |
| `owner` | string | `''` | |
| `repo` | string | `''` | |
| `sourceBranch` | string | `''` | |
| `targetBranch` | string | `''` | |
| `author` | string | `'unknown'` | |
| `diffContent` | string | `''` | |
| `taskDescription` | string | `''` | |
| `guidelines` | string | `''` | |
| `changedFiles` | string | `''` | |
| `repoContext` | string | `''` | |
| `reviewText` | string | `''` | |
| `status` | union | `'fetching'` | `'fetching' \| 'reviewing' \| 'awaiting_approval' \| 'posting' \| 'done' \| 'cancelled'` |
| `error` | string | `''` | |
| `messages` | `BaseMessage[]` | `[]` | reducer `(a,b) => a.concat(b)` |
| `toolCallCount` | number | `0` | anti-infinite-loop counter (Phase 1) |
| `humanNotes` | string | `''` | appended to final GitHub post |
| `humanFeedback` | string | `''` | consumed once, then cleared |
| `revisionCount` | number | `0` | incremented per revise |
| `generateTests` | boolean | `false` | Phase 2 flag |
| `testTypes` | `string[]` | `[]` | e.g. `['unit','integration']` |
| `generatedTestsContent` | string | `''` | |
| `testReviewText` | string | `''` | |
| `testStatus` | union | `'idle'` | `'idle' \| 'generating' \| 'reviewing_tests' \| 'awaiting_approval' \| 'posting' \| 'done'` |
| `testMessages` | `BaseMessage[]` | `[]` | reducer concat, separate from `messages` |
| `testToolCallCount` | number | `0` | anti-infinite-loop counter (Phase 2) |

### 1.2 Node list (8 nodes)

| Node | Kind | Behavior |
|---|---|---|
| `fetchDiff` | plain | logs; returns `{ status: 'reviewing' }` (diff is passed in, not fetched here) |
| `reviewAgent` | agentic (ReAct tool loop) | calls DeepSeek with ReadFile tool; loops on itself while tool calls are requested |
| `humanGate` | plain pass-through | returns `{}`; interrupt point |
| `postToGitHub` | plain stub | returns `{ status: 'done' }`; real posting in processor |
| `testGenAgent` | agentic (ReAct tool loop) | Phase 2 test generation with ReadFile tool |
| `reviewTests` | plain single-shot LLM critic | no tools |
| `testHumanGate` | plain pass-through | returns `{}`; interrupt point |
| `postTestComment` | plain stub | returns `{ testStatus: 'done' }` |

### 1.3 Edges / routing

```
__start__ ──▶ fetchDiff ──▶ reviewAgent
reviewAgent ──(afterReviewAgent)──▶ reviewAgent   if status === 'reviewing'
                                  ─▶ humanGate    otherwise
humanGate   ──(afterHumanGate)──▶ reviewAgent     if status === 'reviewing'
                               ─▶ postToGitHub    if status === 'awaiting_approval'
                               ─▶ END             if status === 'cancelled'
                               ─▶ postToGitHub    (default)
postToGitHub ──(afterPostToGitHub)──▶ testGenAgent  if generateTests && testTypes.length > 0
                                   ─▶ END           otherwise
testGenAgent ──(afterTestGenAgent)──▶ testGenAgent  if testStatus === 'generating'
                                  ─▶ reviewTests    if testStatus === 'reviewing_tests'
                                  ─▶ testHumanGate  otherwise
reviewTests ──▶ testHumanGate
testHumanGate ──(afterTestHumanGate)──▶ postTestComment  if testStatus === 'awaiting_approval'
                                    ─▶ END               if testStatus === 'done'
                                    ─▶ postTestComment   (default)
postTestComment ──▶ END
```

Compile options (exact):

```ts
graph.compile({
  interruptBefore: ['humanGate', 'testHumanGate'],
  checkpointer, // new MemorySaver()
})
```

### 1.4 Human-gate semantics

- `interruptBefore: ['humanGate', 'testHumanGate']` → the graph pauses at the node *before* running it. The processor resumes by calling `graph.invoke(null, config)` with the same `configurable.thread_id`.
- On approve-with-revision (processor `review-revise` job), state is mutated via `updateState` to set `humanFeedback`, increment `revisionCount`, and set `status: 'reviewing'`, then re-invoked; `afterHumanGate` routes back to `reviewAgent`.
- **`revisionCount` is tracked and incremented but there is NO `≤ 3` enforcement anywhere in `review.graph.ts` or `review.processor.ts`.** The only loop guards in the graph are the tool-call counters (`toolCallCount < 10`, `testToolCallCount < 8`). (The "revision loop ≤ 3" is not implemented in these files — report as absent.)

### 1.5 Tool-call loop limits

- `reviewAgent`: continues the tool loop only while `result.toolCalls.length > 0 && state.toolCallCount < 10`.
- `testGenAgent`: continues while `result.toolCalls.length > 0 && state.testToolCallCount < 8`.

### 1.6 `fetchFileContent(owner, repo, ref, path)`

```ts
const token = githubToken || process.env.GITHUB_TOKEN;
if (!token || !owner || !repo) return null;
const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
fetch(url, {
  headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.v3+json' },
})
// !res.ok → return null
// body.encoding === 'base64' && body.content → Buffer.from(content,'base64').toString('utf-8')
// else → null ; catch → null
```

### 1.7 ReadFile tool schema (JSON `tools` array element)

Both phases use `{ type: 'function', function: {...} }`.

Phase 1 (`reviewAgent`):

```json
{
  "type": "function",
  "function": {
    "name": "ReadFile",
    "description": "Read the full content of a file from the repository",
    "parameters": {
      "type": "object",
      "properties": { "path": { "type": "string", "description": "File path relative to repo root" } },
      "required": ["path"]
    }
  }
}
```

Phase 2 (`testGenAgent`) — description only differs:

```
Read the full content of a file from the repository to understand imports, types, and existing patterns.
```

(Everything else identical.)

### 1.8 DeepSeek call parameters (all graph nodes)

```ts
{ apiKey: deepseekApiKey || process.env.DEEPSEEK_API_KEY || '',
  model: 'deepseek-chat',
  temperature: 0.3,
  maxTokens: 4096,
  messages: apiMessages,
  tools }
```

`reviewTests` passes `tools: []`; the two agentic nodes pass the ReadFile tool array.

### 1.9 Message replay into the API (used by `reviewAgent` only; test phase does NOT replay `testMessages`)

The API message list starts with system + user. Then for each `m` of `state.messages`:

- `m._getType() === 'ai'` → push `{ role: 'assistant', content: (typeof content === 'string' ? content : JSON.stringify(content)) }`, plus `entry.tool_calls = aiMsg.tool_calls` when present.
- `m._getType() === 'tool'` → push `{ role: 'tool', tool_call_id: toolMsg.tool_call_id, content: (typeof content === 'string' ? content : JSON.stringify(content)) }`.

### 1.10 `reviewAgent` prompt templates (VERBATIM)

`repoContextBlock` (only when `state.repoContext` truthy):

```
\n## Repository Context\n{repoContext.slice(0, 4000)}\n
```

System prompt (4 lines joined with `\n`):

```
You are a code reviewer for an automated governance platform.
You have access to a ReadFile tool to fetch file contents on demand.
Use ReadFile when you need full file content not visible in the diff.
After reading files, produce a final review in markdown.
```

`feedbackBlock` (only when `state.humanFeedback` truthy), lines joined with `\n`:

```
(empty line)
## Reviewer Feedback
The human reviewer has requested the following changes or additional analysis:
(empty line)
{state.humanFeedback}
(empty line)
Please address this feedback in your revised review. Focus on the areas mentioned.
(empty line)
```

User prompt — array joined with `\n` (template literals interpolate state):

```
## Task Description
{taskDescription || '(No task description)'}

## Coding Standards
{guidelines || '(None configured)'}

## Diff
```diff
{diffContent?.slice(0, 8000) || '(No diff)'}
```
{repoContextBlock}{feedbackBlock}
## Instructions
1. If you need to see a file, use the ReadFile tool with the file path.
2. When you have enough context, produce the final review.

Final review format:
## Code Review for PR #{prNumber}\n
### Summary\n...\n
### Findings\n- **finding**: explanation\n
### Verdict\nPASS | WARNING | FAIL
```

(Note: the "Final review format" lines contain literal `\n` characters because they are template literals inside a `.join('\n')` array.)

On tool-call branch: for each `ReadFile` call, `JSON.parse(tc.function.arguments)` → `args.path`; push `ToolMessage({ content: content || '[File not found]', tool_call_id: tc.id, name: 'ReadFile' })`. Return `{ messages: newMessages, toolCallCount: +1, status: 'reviewing', humanFeedback: '' }`.

On final: `reviewText = result.content || 'No review generated'`; return `{ reviewText, status: 'awaiting_approval', messages: [AIMessage(reviewText)], humanFeedback: '' }`.

On error: return `{ reviewText: '## Review Error\n\nFailed to generate review: {err.message}', status: 'awaiting_approval', error: err.message, humanFeedback: '' }`.

### 1.11 `testGenAgent` prompt templates (VERBATIM)

`repoContextBlock` (Phase 2, header is `## Repository Structure`):

```
\n## Repository Structure\n{repoContext.slice(0, 4000)}\n
```

System prompt (joined `\n`), where `types = state.testTypes.join(' and ')`:

```
You are a test engineer. Write tests for the provided code changes.
Generate {types} tests.

FIRST: read any files you need using the ReadFile tool — do not guess
imports, mock setups, or existing test patterns. Read actual source files
and existing test files in the repository for accurate context.

UNIT TESTS:
- Match the project's existing test framework and patterns.
- Mock external dependencies (APIs, databases, file system) using the
  same mocking library the project already uses.
- Test both happy path and edge cases.
- Use real imports from actual source files.

INTEGRATION TESTS:
- Test API endpoints, database interactions, or service boundaries.
- Use the same test setup (supertest, test containers, etc.) as the project.
- Verify request/response contracts against actual types/interfaces.

Output: raw TypeScript/JavaScript test code in code blocks.
Include a comment at the top listing which files you read for context.
```

User prompt (joined `\n`):

```
## Task Description
{taskDescription || '(No task description)'}

## Changed Files
{changedFiles || '(Unknown)'}

## Diff
```diff
{diffContent?.slice(0, 6000) || '(No diff)'}
```
{repoContextBlock}
## Instructions
1. Read the actual source files that changed to understand full context.
2. Read existing test files in the project to match patterns and setup.
3. Generate {types} tests that integrate with the existing codebase.
Output valid code with correct imports. Do not guess paths or mock setups.
```

Tool loop branch returns `{ testMessages: newMessages, testToolCallCount: +1, testStatus: 'generating' }`.
Final: `generatedTestsContent = content || '// No tests generated'`; return `{ generatedTestsContent, testStatus: 'reviewing_tests', testMessages: [AIMessage(testContent)] }`.
Error: `{ generatedTestsContent: '// Test generation failed: {err.message}', testStatus: 'awaiting_approval' }`.

### 1.12 `reviewTests` prompt templates (VERBATIM)

System prompt (joined `\n`):

```
You are a test reviewer for an automated governance platform.
Review the generated tests for:
1. Correctness — do the tests actually test the code changes?
2. Coverage — are edge cases, error paths, and happy paths covered?
3. Structure — are mocks appropriate, assertions meaningful?
4. Maintainability — clear test names, no hardcoded magic values?

Output: a markdown review with Summary, Findings, and Verdict (PASS | NEEDS_WORK | FAIL).
If tests need changes, specify exactly what to fix.
```

User prompt (joined `\n`):

```
## Original Code Changes
```diff
{diffContent?.slice(0, 6000) || '(No diff)'}
```

## Generated Tests
```
{generatedTestsContent?.slice(0, 12000) || '(No tests)'}
```

## Task Description
{taskDescription || '(No description)'}

Review these tests against the original code changes.
Verdict: PASS | NEEDS_WORK | FAIL
```

Returns `{ testReviewText, testStatus: 'awaiting_approval', testMessages: [...testMessages, AIMessage(reviewText)] }`.
Error: `{ testReviewText: '## Test Review Error\n\nFailed to review tests: {err.message}', testStatus: 'awaiting_approval' }`.

### 1.13 Conditional router functions (exact)

```ts
function afterHumanGate(state) {
  switch (state.status) {
    case 'reviewing': return 'reviewAgent';
    case 'awaiting_approval': return 'postToGitHub';
    case 'cancelled': return 'END';
    default: return 'postToGitHub';
  }
}
function afterReviewAgent(state) {
  if (state.status === 'reviewing') return 'reviewAgent';
  return 'humanGate';
}
function afterPostToGitHub(state) {
  if (state.generateTests && state.testTypes.length > 0) return 'testGenAgent';
  return 'END';
}
function afterTestGenAgent(state) {
  if (state.testStatus === 'generating') return 'testGenAgent';
  if (state.testStatus === 'reviewing_tests') return 'reviewTests';
  return 'testHumanGate';
}
function afterTestHumanGate(state) {
  switch (state.testStatus) {
    case 'awaiting_approval': return 'postTestComment';
    case 'done': return 'END';
    default: return 'postTestComment';
  }
}
```

Module-level injectable deps: `setGraphDependencies({ deepseekApiKey?, githubToken? })` sets module-level vars.

---

## 2. `review.processor.ts` — BullMQ `reviews` worker

### 2.1 Job types

- `review-analyze` → `processAnalyzeJob` (data `ReviewJobData`)
- `review-revise` → `processReviseJob` (data `ReviseJobData`)
- `review-post` → `processPostJob` (data `PostJobData`)
- `test-post` → `processTestPostJob` (data `TestPostJobData`)
- unknown → `throw new Error('Unknown review job type: ' + jobType)`

Job data shapes:

```ts
ReviewJobData { threadId, prNumber, prTitle, commitSha, owner, repo,
  sourceBranch, targetBranch, author, diffContent, taskDescription?, guidelines?,
  repoContext?, changedFiles? }
ReviseJobData { threadId, feedback }
PostJobData { threadId, notes?, generateTests?, testTypes? }
TestPostJobData { threadId }
```

### 2.2 `processAnalyzeJob`

1. `setGraphDependencies({ deepseekApiKey: config.get('DEEPSEEK_API_KEY'), githubToken: config.get('GITHUB_TOKEN') })`.
2. `buildReviewGraph()`; initialState with all job fields, `status: 'fetching'`.
3. `graph.invoke(initialState, { configurable: { thread_id: data.threadId } })`.
4. `reviewsService.savePendingReview(threadId, { prNumber, prTitle, owner, repo, sourceBranch, targetBranch, author, reviewText: result.reviewText || '', diffContent, taskDescription, guidelines, contextRetrieved: { changedFiles, repoContext }, status: 'awaiting_approval' })`.
5. returns `{ threadId, status: 'awaiting_approval' }`.

### 2.3 `processReviseJob`

1. `graph.getState(config)`; missing → `throw new Error('No checkpoint found for thread ' + threadId)`.
2. `newRevisionCount = (currentState.revisionCount || 0) + 1`.
3. `graph.updateState(config, { humanFeedback: feedback, revisionCount: newRevisionCount, status: 'reviewing' })`.
4. `graph.invoke(null, config)`.
5. `savePendingReview` again (same fields, `status: 'awaiting_approval'`).
6. returns `{ threadId, status: 'awaiting_approval' }`.

### 2.4 `processPostJob`

1. `hasTests = generateTests && testTypes && testTypes.length > 0`.
2. `finalBody = reviewState.reviewText || 'No review content'`.
3. If `notes && notes.trim()`: `finalBody = finalBody + '\n\n---\n\n### Reviewer\'s Notes\n\n' + notes.trim()` (exact string: `\n\n---\n\n### Reviewer's Notes\n\n`).
4. If `notes` (truthy, even whitespace): `updateState({ humanNotes: notes, status: 'awaiting_approval' })`.
5. `reviewCommenter.postComment(owner, repo, prNumber, finalBody)`.
6. If `hasTests`: `updateState({ generateTests: true, testTypes })`; `graph.invoke(null, config)`; `savePendingTestReview(threadId, { prNumber, prTitle, owner, repo, sourceBranch, targetBranch, author, generatedTestsContent: testResult.generatedTestsContent || '', testReviewText: testResult.testReviewText || '', testTypes, status: 'awaiting_approval' })`; returns `{ threadId, status: 'awaiting_test_approval' }`.
7. Else: `graph.invoke(null, config)`; `updateReviewStatus(threadId, 'done')`; returns `{ threadId, status: 'done' }`.

### 2.5 `processTestPostJob`

1. `testContent = reviewState.generatedTestsContent || ''`.
2. If `!testContent.trim()`: warn, `graph.invoke(null, config)`, `updateReviewStatus('done')`, return done.
3. `testPath = deriveTestPath(reviewState.repoContext || '', reviewState.prNumber)`.
4. `commitFileToBranch({ owner, repo, path: testPath, content: testContent, branch: sourceBranch, message: 'test: AI-generated ' + (testTypes || ['test']).join('/') + ' tests for PR #' + prNumber })`.
5. Build `summaryBody` (VERBATIM, array joined `\n`):

```
## ✅ AI-Generated Tests Committed

**File:** `{testPath}`
**Types:** {(testTypes || []).join(', ') || 'test'}

CI is running the generated tests. [View checks](https://github.com/{owner}/{repo}/pull/{prNumber}/checks)

---

### Test Review

{testReviewText || 'No test review generated.'}

<details><summary>Generated test code</summary>

```typescript
{testContent.slice(0, 8000)}{testContent.length > 8000 ? '\n// ... (truncated, see committed file for full content)' : ''}
```

</details>
```

6. `postComment(owner, repo, prNumber, summaryBody)`.
7. `graph.invoke(null, config)`; `updateReviewStatus('done')`.

### 2.6 `deriveTestPath(repoContext, prNumber)` (exact algorithm)

```ts
const filePattern = /^\s*[MAD]\s+(.+)$/gm;
const matches = [...repoContext.matchAll(filePattern)];
for (const match of matches) {
  const filePath = match[1].trim();
  if (filePath.match(/\.(test|spec)\.(ts|js|tsx|jsx)$/)) continue;
  if (filePath.includes('__tests__')) continue;
  if (filePath.match(/\.(test|spec)\./)) continue;
  const dir = filePath.substring(0, filePath.lastIndexOf('/'));
  const fileName = filePath.substring(filePath.lastIndexOf('/') + 1);
  const baseName = fileName.replace(/\.(ts|js|tsx|jsx)$/, '');
  const ext = fileName.endsWith('.tsx') ? '.tsx' : fileName.endsWith('.jsx') ? '.jsx' : '.ts';
  return `${dir}/__tests__/${baseName}.test${ext}`;
}
return `apps/backend/src/__tests__/ai-generated-pr-${prNumber}.test.ts`;
```

---

## 3. `review-commenter.ts` — GitHub write client (Octokit)

Constructor: `new Octokit({ auth: GITHUB_TOKEN })`; logs warning if token missing.

Interfaces:

```ts
ReviewComment { path: string; position: number; body: string }
PostReviewParams { owner, repo, prNumber, commitId, comments: ReviewComment[],
  event?: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE', body?: string }
```

Methods (exact API calls):

- `postReview(params)` → `octokit.rest.pulls.createReview({ owner, repo, pull_number: prNumber, commit_id: commitId, event (default 'COMMENT'), body: body || undefined, comments: comments.map(c => ({ path: c.path, position: c.position, body: c.body })) })`; returns `response.data.html_url`.
- `postComment(owner, repo, prNumber, body)` → `octokit.rest.issues.createComment({ owner, repo, issue_number: prNumber, body })`; returns `html_url`.
- `commitFileToBranch({ owner, repo, path, content, branch, message })` → `octokit.rest.repos.createOrUpdateFileContents({ owner, repo, path, message, content: Buffer.from(content).toString('base64'), branch })`.
- `getDiff(owner, repo, prNumber)` → `octokit.rest.pulls.get({ owner, repo, pull_number: prNumber, mediaType: { format: 'diff' } })`; returns data cast to string.
- `updateComment(owner, repo, commentId, body)` → `octokit.rest.pulls.updateReviewComment({ owner, repo, comment_id: commentId, body })`.

---

## 4. `llm-deepseek.ts` — DeepSeek transport

### 4.1 Non-streaming request (exact)

```
POST https://api.deepseek.com/v1/chat/completions
Headers: Content-Type: application/json, Authorization: Bearer {apiKey}
Body: {
  model,
  messages,
  tools: tools ?? [],
  temperature,
  max_tokens: maxTokens
}
```

Error handling: `if (!response.ok) throw new Error('DeepSeek API error ' + response.status + ': ' + await response.text())`.
`choice = data.choices?.[0]?.message`; `if (!choice) throw new Error('No response from DeepSeek')`.
Return: `{ content: choice.content ?? '', rawToolCalls: (choice.tool_calls ?? []), promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: data.usage?.completion_tokens ?? 0 }`.

### 4.2 Public clients

- `callDeepSeekChat({ apiKey, model, temperature, maxTokens, systemPrompt, userPrompt, signal? })` → messages `[{role:'system',content:systemPrompt},{role:'user',content:userPrompt}]`; returns `{ content, promptTokens, completionTokens }`.
- `callDeepSeekWithTools({ apiKey, model, temperature, maxTokens, messages, tools, signal? })` → returns `{ content, toolCalls: rawToolCalls.map(tc => ({ id: tc.id, name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '' })), promptTokens, completionTokens }`.
- `callDeepSeekWithRawTools({ apiKey, model, temperature, maxTokens, messages, tools, signal? })` → returns `{ content, toolCalls: rawToolCalls, promptTokens, completionTokens }` (raw `{ id, type:'function', function:{name, arguments} }`).

### 4.3 `callDeepSeekStreaming` (SSE)

Request body adds `stream: true`. Reads `response.body.getReader()`, `TextDecoder` with `{ stream: true }`.

Loop:
- Before each `reader.read()`: `if (signal?.aborted) { reader.cancel(); throw new DOMException('Analysis cancelled by user', 'AbortError'); }`.
- Split chunk on `\n`; only lines starting `data: `; strip first 6 chars, trim; skip `[DONE]`.
- `JSON.parse(data)`; `delta = parsed.choices?.[0]?.delta`; skip if absent.
- `delta.content` → append to `fullContent`, call `onToken`.
- `delta.tool_calls` → accumulate into `Map<number, DeepSeekRawToolCall>` keyed by `tc.index ?? 0`. Init entry `{ id:'', type:'function', function:{ name:'', arguments:'' } }`; `if (tc.id) entry.id = tc.id`; `if (tc.function?.name) entry.function.name += tc.function.name`; `if (tc.function?.arguments) entry.function.arguments += tc.function.arguments` (string concatenation).
- Unparseable lines swallowed in try/catch.

Returns `{ content: fullContent, toolCalls: [...toolCallAccumulator.values()] }` (no token usage in streaming result).

Types: `DeepSeekMessage { role: 'system'|'user'|'assistant'|'tool', content?, tool_calls?, tool_call_id? }`; `DeepSeekRawToolCall { id, type:'function', function:{ name, arguments } }`.

---

## 5. `audit.processor.ts` — BullMQ `audits` worker

### 5.1 Engine selection (`process`)

1. `arm = experimentsService.resolveArm(organizationId, prNumber, repositoryFullName)`. If arm → `processWithStrategy(job, arm)` then `experimentsService.recordRun({ experimentId, variantId, auditId, prNumber, repositoryFullName, strategy, verdict, complianceScore, efficiencyScore, coverageScore, latencyMs, promptTokens, completionTokens, agreedWithInline: await computeAgreedWithInline(job, outcome.verdict), parseOk: outcome.parseOk ?? null })`; return `{ auditId }`.
2. Else `activeFlow = promotionsService.resolveActiveFlow(organizationId, repositoryId)`. If activeFlow → `processViaFlow(job, activeFlow.variant, activeFlow.id)`.
3. Else `auditMode === 'sdk'` → `processViaSDK`, otherwise `processInline`.

`auditMode` set in constructor from `AUDIT_MODE` env: `'sdk'` → `'sdk'`, else `'inline'`. (There is NO direct env switch to `deepseek` — deepseek runs only when an experiment arm assigns engine `deepseek`.)

`processWithStrategy` dispatch:

```ts
switch (arm.strategy.engine) {
  case 'deepseek': return processViaDeepSeek(job, arm.strategy);
  case 'sdk': return processViaSDK(job);
  case 'inline': default: return processInline(job);
}
```

### 5.2 `processViaFlow` (promoted active flow)

- Loads org's enabled guidelines (`db.select().from(codeGuidelines).where(eq(organizationId))`, filter `isEnabled`).
- `flowRunner.run(strategy, { prTitle: prTitle ?? 'PR ' + prNumber, diffContent, taskDescription, tenantId: organizationId, guidelines: [{name, description, pattern, severity}] })`.
- `durationMs = Date.now() - start`.
- `persistAudit({ ...outcome fields, auditDurationMs: durationMs }, scopeCreepDetected ? { filePath: 'N/A (flow runner)', description: 'Flow runner detected scope creep. Actual LOC (' + actualLoc + ') vs estimated (' + estimatedLoc + ').', actualLoc, expectedLoc: estimatedLoc } : null)`.
- If `repositoryFullName`: `recordActiveFlowRun({ activeFlowId, repositoryFullName, prNumber, flow: strategy.flow ?? 'sequential', verdict, complianceScore, efficiencyScore, coverageScore, latencyMs: durationMs, promptTokens, completionTokens, toolCalls })`.

### 5.3 `computeInlineVerdict` (no persistence)

Load guidelines, split `diffContent` on `'\n'`. For each enabled guideline: `new RegExp(pattern, 'gi')`, `pattern.exec(line)` per line; severity `'error'` → errorCount++, `'warning'` → warningCount++. Invalid regex caught/skipped.
Verdict: `errorCount > 0 → FAIL`; `warningCount > 0 → WARNING`; else `PASS`.
`computeAgreedWithInline = (computeInlineVerdict(job) === verdict)`.

### 5.4 `processInline` (scores / verdict)

- `violations` entries: `{ guideline: name, severity, line: i + 1, match: match[0] }` (only first match per line captured by `exec`); `violatedGuidelineNames` set of names.
- Verdict: `errorCount > 0 → FAIL`, `warningCount > 0 → WARNING`, else `PASS`.
- Scope creep:
  - `addedLines = lines.filter(l => l.startsWith('+') && !l.startsWith('+++'))`
  - `removedLines = lines.filter(l => l.startsWith('-') && !l.startsWith('---'))`
  - `actualLoc = addedLines.length + removedLines.length`
  - `estimatedLoc = 150` (constant)
  - `scopeCreepDetected = actualLoc > estimatedLoc * 2`
- `complianceScore = scoreGuidelines(activeGuidelines.length, violatedGuidelineNames.size)` (see §A below).
- `efficiencyScore = estimatedLoc > 0 ? (actualLoc <= estimatedLoc ? 100 : Math.max(0, Math.round((estimatedLoc / actualLoc) * 100))) : null`.
- `coverageScore = null` (always, inline).
- `persistAudit` with scope violation `{ filePath: 'N/A (scope creep by LOC)', description: 'Actual LOC (' + actualLoc + ') exceeded estimated (' + estimatedLoc + ') by >2x. Scope creep detected.', actualLoc, expectedLoc: estimatedLoc }`.
- Outcome `parseOk: true`.

### 5.5 `processViaSDK`

- Prompt = `buildAuditPrompt({ prTitle, diffContent, changedFiles, taskDescription, guidelines: activeGuidelines })`.
- Claude Agent SDK `query({ prompt, options: { allowedTools: ['Read','Grep','Glob'], permissionMode: 'default', maxTurns: 15, model: config.get('SDK_MODEL') || 'claude-sonnet-4-20250514', systemPrompt: [...].join(' ') } })`.
  - SDK systemPrompt (5 lines joined with a single space `' '`):
    ```
    You are a code reviewer for an automated governance platform. Read the provided files and diff, check against the coding standards, and return a JSON verdict. Do NOT modify any files. Do NOT run commands. Only use Read, Grep, and Glob tools to explore the code you were given.
    ```
- Accumulate `assistant` messages' `content` blocks where `type === 'text'`; join with `'\n'`.
- `sd = parseComplianceJson<EngineOutput>(rawText)`.
- Score extraction with defaults:
  - `verdict = sd?.verdict ?? AuditVerdict.WARNING`
  - `totalViolations = sd?.totalViolations ?? 0`
  - `errorCount = sd?.errorCount ?? 0`
  - `warningCount = sd?.warningCount ?? 0`
  - `scopeCreepDetected = sd?.scopeCreepDetected ?? false`
  - `actualLoc = sd?.actualLoc ?? 0`
  - `estimatedLoc = sd?.estimatedLoc ?? 150`
  - `complianceScore/efficiencyScore/coverageScore = clampScore(sd?.... ?? null)`
- `persistAudit` with scope violation `{ filePath: sd?.scopeFile ?? 'N/A', description: sd?.scopeDescription ?? 'SDK analysis detected scope creep. Actual LOC (' + actualLoc + ') vs estimated (' + estimatedLoc + ').', actualLoc, expectedLoc: estimatedLoc }`.
- Outcome `parseOk: sd !== null`.

### 5.6 `processViaDeepSeek`

- Requires `DEEPSEEK_API_KEY` else `throw new Error('DEEPSEEK_API_KEY is required for the deepseek engine')`.
- `userPrompt = buildPromptForStrategy({...}, strategy.promptVariant)`.
- `callDeepSeekChat({ apiKey, model: strategy.modelId, temperature: strategy.temperature, maxTokens: strategy.maxTokens, systemPrompt: 'You are a code reviewer for an automated governance platform.', userPrompt })`.
- `sd = parseComplianceJson<EngineOutput>(content)`; `parseOk = sd !== null`.
- Same score extraction/defaults as SDK (`estimatedLoc` default 150).
- `persistAudit` with scope violation `{ filePath: sd?.scopeFile ?? 'N/A', description: sd?.scopeDescription ?? 'AI analysis detected scope creep. Actual LOC (' + actualLoc + ') vs estimated (' + estimatedLoc + ').' }`.
- Returns `promptTokens` and `completionTokens` (unlike SDK).

### 5.7 `buildAuditPrompt(params)` (VERBATIM, joined `\n`)

`guidelinesText` = `guidelines.map(g => '- **' + g.name + '** [' + g.severity + ']: ' + (g.description || g.pattern)).join('\n')`, or `'(No guidelines configured for this organization)'`.
`taskSection` = `'## Task Description (requirements to check coverage against)\n' + taskDescription + '\n'` when taskDescription present, else `''`.

```
You are an AI code reviewer for an automated governance platform.

## PR Title
{prTitle}

{taskSection}## Coding Standards (check these)
{guidelinesText}

## Diff
```diff
{diffContent}
```

## Changed Files (full content for context)
{filesText}

## Instructions
Analyze this PR against the coding standards and the full file context. Return your findings as valid JSON with exactly this shape:

```json
{
  "verdict": "pass" | "warning" | "fail",
  "totalViolations": <number>,
  "errorCount": <number>,
  "warningCount": <number>,
  "scopeCreepDetected": <boolean>,
  "actualLoc": <number>,
  "estimatedLoc": <number>,
  "scopeFile": "<string or null>",
  "scopeDescription": "<string or null>",
  "complianceScore": <number 0-100>,
  "efficiencyScore": <number 0-100>,
  "coverageScore": <number 0-100>,
  "summary": "<one-paragraph summary of findings>"
}
```

## Scoring Guide
- complianceScore: % of coding standards the code followed. Count each guideline. If code violates it, mark failed. Score = (passed / total) * 100.
- efficiencyScore: Is code appropriately sized? If actualLoc ≤ estimatedLoc → 100. Otherwise: (estimated / actual) * 100, minimum 0. This penalizes over-engineering.
- coverageScore: Does code cover all requirements from the task description? 100 = every requirement addressed. Deduct for each missing/incomplete requirement. If no task description provided, use 100.

Do not output anything except the JSON object. Do not wrap it in markdown fences.
```

(Note: `taskSection` is concatenated with no blank line separator between it and the `## Coding Standards` line — `taskSection` already ends in `\n`.)

### 5.8 `buildPromptForStrategy(params, variant)` (exact)

- `base = buildAuditPrompt(params)`.
- `'baseline'` / `'json'` / default → `base`.
- `'cot'` → `base.replace('## Instructions', '## Instructions\nThink step-by-step about each coding standard and requirement before assigning any score.\n')`.
- `'few-shot'` → `base + '\n\n## Worked Example\n' + '{"verdict":"pass","totalViolations":0,"errorCount":0,"warningCount":0,"scopeCreepDetected":false,"actualLoc":40,"estimatedLoc":150,"scopeFile":null,"scopeDescription":null,"complianceScore":100,"efficiencyScore":100,"coverageScore":100,"summary":"Clean change, all standards followed."}\n'`.

### 5.9 `EngineOutput` JSON shape (expected from sdk/deepseek)

```ts
{
  verdict: AuditVerdict,            // 'pass' | 'fail' | 'warning'
  totalViolations: number,
  errorCount: number,
  warningCount: number,
  scopeCreepDetected: boolean,
  actualLoc: number,
  estimatedLoc: number,
  scopeFile: string | null,
  scopeDescription: string | null,
  complianceScore: number,
  efficiencyScore: number,
  coverageScore: number,
  summary: string,
}
```

### 5.10 `AuditOutcome` (normalized, returned to experiment recording)

```ts
{ auditId, verdict, complianceScore, efficiencyScore, coverageScore,
  latencyMs, promptTokens?, completionTokens?, parseOk? }
```

---

## 6. `experiment-stats.ts` — statistics

### 6.1 `MODEL_PRICING` (exact, $ per 1M tokens, input/output)

| modelId | input | output |
|---|---|---|
| `deepseek-v4-pro` | 0.4 | 1.1 |
| `deepseek-v4-flash` | 0.1 | 0.3 |
| `deepseek-chat` | 0.27 | 1.1 |
| `deepseek-reasoner` | 0.55 | 2.19 |
| `claude-sonnet-4-20250514` | 3 | 15 |
| `claude-haiku-4-5-20251001` | 0.8 | 4 |
| `claude-opus-4-20250514` | 15 | 75 |
| `gemini-2.0-flash` | 0.1 | 0.4 |
| `gemini-2.0-pro` | 1.25 | 5 |

`costUsdOf(modelId, promptTokens, completionTokens)` = `(promptTokens * price.input + completionTokens * price.output) / 1_000_000`, or `null` if model not in table.

### 6.2 `hashBucket(key)` — FNV-1a (exact)

```ts
let h = 0x811c9dc5;                       // 2166136261
for (let i = 0; i < key.length; i += 1) {
  h ^= key.charCodeAt(i);
  h = Math.imul(h, 0x01000193);           // 16777619
}
return Math.abs(h) % 100;                 // → 0..99
```

`Math.imul` gives 32-bit signed multiplication (JS bitwise semantics).

### 6.3 `decisionToAccepted(action)`

`'approve' → true`; `'revise' → false`; else `null`.

### 6.4 `clamp01(x)` = `Math.min(1, Math.max(0, x))`.

### 6.5 `composeScore(subs, weights)`

Weighted mean, renormalized over components with non-null data and `weight > 0`:

```
numerator += subs[key] * weights[key]; denominator += weights[key]
(keys: accuracy, quality, acceptance, speed, cost; skip when subs[key] null/undefined/non-finite or weight <= 0)
return denominator > 0 ? numerator / denominator : null
```

### 6.6 `mean(values)` = sum/n; `null` when empty.

### 6.7 `sd(values)` — sample standard deviation: `sqrt( Σ(v-m)² / (n-1) )`; `null` when `n < 2`.

### 6.8 `normCI(values)` = `m ± 1.96 * s / sqrt(n)`; `null` when mean or sd null.

### 6.9 `wilsonCI(successes, trials)` (95%, exact)

```
trials <= 0 → null
z = 1.96
p = successes / trials
denom = 1 + z²/trials
center = (p + z²/(2·trials)) / denom
margin = z·sqrt(p·(1−p)/trials + z²/(4·trials²)) / denom
return [max(0, center−margin), min(1, center+margin)]
```

### 6.10 `deltaVerdict(delta, se)`

```
delta − 1.96·se > 0 → 'better'
delta + 1.96·se < 0 → 'worse'
else                → 'inconclusive'
```

### 6.11 `selectWinner(arms: CandidateArm[])`

Eligible = arms where `minSampleReached && composite !== null && vsControl !== null && vsControl.compositeVerdict === 'better'`. Pick highest `composite`. Return `{ variantId, vendor, modelId, composite, samples, compositeVerdict: 'better' }` or `null`.

### 6.12 `erfcApprox(x)` — Abramowitz–Stegun 7.1.26

```ts
const t = 1 / (1 + 0.5 * Math.abs(x));
const tau = t * Math.exp(
  -x*x - 1.26551223 +
  t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
  t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))
);
return x >= 0 ? tau : 2 - tau;
```

### 6.13 `twoSidedPFromZ(z)`

`z` non-finite → NaN; `z === 0` → 1; else `min(1, max(0, erfcApprox(|z| / SQRT2)))`.

### 6.14 `normQuantile(p)` — Acklam's inverse normal CDF (exact coefficients)

- `p <= 0 → -Infinity`, `p >= 1 → Infinity`.
- `plow = 0.02425`, `phigh = 1 - plow`.
- Coefficients `a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239]`, `b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1]`, `c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]`, `d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416]`.
- `p < plow`: `q = sqrt(-2 ln p)`; `(((((c0·q+c1)·q+c2)·q+c3)·q+c4)·q+c5) / ((((d0·q+d1)·q+d2)·q+d3)·q+1)`.
- `p <= phigh`: `q = p − 0.5; r = q²`; `(((((a0·r+a1)·r+a2)·r+a3)·r+a4)·r+a5)·q / (((((b0·r+b1)·r+b2)·r+b3)·r+b4)·r+1)`.
- else: `q = sqrt(-2 ln(1−p))`; negative of the low-tail expression.

### 6.15 `bonferroniCorrection(pValues, m?)` = `min(1, p * (m ?? pValues.length))`; empty → all 1.

### 6.16 `holmCorrection(pValues)` — Holm–Bonferroni step-down

Sort finite p-values ascending (keeping original index), then adjusted = `min(1, max(prev, p_k * (n − k)))` where k is 0-based rank; cap prev for monotonicity. Non-finite p-values remain `1`.

### 6.17 `sampleSizeForProportions(p1, p2, power = 0.8, alpha = 0.05)`

```
zAlpha = normQuantile(1 − alpha/2)
zBeta  = normQuantile(power)
p = (p1 + p2)/2
d = |p2 − p1|
d < 1e-12 → Infinity
return ceil( (zAlpha + zBeta)² · p · (1−p) · 2 / d² )
```

---

## 7. `eval-metrics.ts` — evaluation metrics & two-sample stats

### 7.1 `tokenize(text)` = `text.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 0)`.

### 7.2 `precisionRecallF1(reference, predicted)`

Both empty sets → `{1,1,1}`; one empty → `{0,0,0}`. Else token-set overlap: `precision = inter/pred.size`, `recall = inter/ref.size`, `f1 = (2·p·r)/(p+r)` (0 if `p+r === 0`).

### 7.3 `jaccardSimilarity(a, b)` = `inter / union`; both empty → 1; `union === 0` → 0.

### 7.4 `levenshteinDistance(a, b)` — standard DP with cost `a[i-1]===b[j-1] ? 0 : 1`, `min(ins, del, sub)`.

### 7.5 `editSimilarity(a, b)` = `1 − dist / max(a.length, b.length)`; both empty → 1.

### 7.6 `mean(values)` = sum/n (0 when empty). `sampleVariance(values)` = `Σ(v−m)²/(n−1)` (0 when n<2).

### 7.7 `pooledStd(a, b)` = `sqrt(((na−1)·va + (nb−1)·vb) / (na+nb−2))`; NaN if either n<2.

### 7.8 `cohensD(a, b)` = `(mean(b) − mean(a)) / pooledStd`; NaN if pooledStd non-finite or 0.

### 7.9 Gamma/Beta (used by t-test)

- `logGamma(x)` — Lanczos `g = 7`, coefficients `[0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7]`; reflection when `x < 0.5`.
- `betacf(a,b,x)` — continued fraction, `MAXIT=200, EPS=3e-14, FPMIN=1e-300` (Numerical Recipes).
- `regularizedIncompleteBeta(a,b,x)` — `x<=0 → 0`, `x>=1 → 1`; `bt = exp(logGamma(a+b) − logGamma(a) − logGamma(b) + a·ln x + b·ln(1−x))`; if `x < (a+1)/(a+b+2)` → `bt·betacf(a,b,x)/a`, else `1 − bt·betacf(b,a,1−x)/b`.

### 7.10 `welchTTest(valuesA, valuesB)` (two-sided Welch, exact)

```
na, nb < 2 → { t: NaN, df: NaN, pValue: NaN }
se = sqrt(va/na + vb/nb)
se === 0 → { t: 0, df: na+nb−2, pValue: 1 }
t = (mb − ma) / se
df = (va/na + vb/nb)² / ( (va/na)²/(na−1) + (vb/nb)²/(nb−1) )
x = df / (df + t²)
pValue = regularizedIncompleteBeta(df/2, 0.5, x)
```

(Welch–Satterthwaite df, exact.)

### 7.11 `erfc(x)` — same Abramowitz–Stegun 7.1.26 as §6.12 (duplicated locally).

### 7.12 `twoProportionZTest(successA, nA, successB, nB)`

```
nA<=0 || nB<=0 → { z: NaN, pValue: NaN }
pA = successA/nA ; pB = successB/nB
pooled = (successA + successB) / (nA + nB)
se = sqrt(pooled·(1−pooled)·(1/nA + 1/nB))
se === 0 → { z: 0, pValue: 1 }
z = (pB − pA) / se
pValue = erfc(|z| / SQRT2)
```

### 7.13 `meanCI(values)` = `m ± 1.96·sqrt(sampleVariance)/sqrt(n)`; n<2 → `[mean, mean]`.

### 7.14 Chi-square (regularized incomplete gamma)

- `gser(a,x)` / `gcf(a,x)` — Numerical Recipes series/continued fraction, `MAXIT=200, EPS=3e-14, FPMIN=1e-300`.
- `gammp(a,x)` = `gser` when `x < a+1`, else `1 − gcf`.
- `chiSquarePValue(chi2, dof)` = `1 − gammp(dof/2, chi2/2)`; `dof<=0 || !finite(chi2) || chi2<0` → NaN; `chi2===0` → 1.

### 7.15 `chiSquareIndependence(successA, nA, successB, nB, opts = { alpha?, yatesCorrection? })`

```
alpha = opts.alpha ?? 0.05
a = successA ; b = nA − successA ; c = successB ; d = nB − successB
N = a+b+c+d
invalid if N<=0 or any negative or any row/col margin zero
expected = { a: rowA·colA/N, b: rowA·colB/N, c: rowB·colA/N, d: rowB·colB/N }
valid = min(expected) >= 5                       // Cochran's rule
chi2 = N·(a·d − b·c)² / (rowA·rowB·colA·colB)
if yatesCorrection !== false:                    // Yates applied by DEFAULT
  numerator = max(0, |a·d − b·c| − N/2)²
  chi2 = N·numerator / (rowA·rowB·colA·colB)
pValue = chiSquarePValue(chi2, 1)
significant = valid && pValue < alpha
```

Return shape `{ chiSquare, dof: 1, pValue, expected, valid, significant }`.

---

## 8. `experiment-ranking.ts` — ranking/blending

### 8.1 `normalizeRankScore(rank, n)`

```
n <= 1 → 100
clamped = max(1, min(n, round(rank)))
return (n − clamped) / (n − 1) * 100
```

### 8.2 `normalizeRankings(rankings)` = map each to `{ variantId, rankScore: normalizeRankScore(rank, n) }` with `n = rankings.length`.

### 8.3 `blendFinalScore(composite, rankingScore, rankingWeight)`

```
w = clamp01(rankingWeight)
both null → null ; composite null → rankingScore ; rankingScore null → composite
return composite·(1 − w) + rankingScore·w
```

### 8.4 `pickHighestScore(arms)` — max `finalScore` (skipping nulls), `null` if none.

---

## 9. `promotions.service.ts` — active flows ("the plugin")

### 9.1 `promote(experimentId, input)`

- `index = input.variantId === 'control' ? -1 : Number(input.variantId.split('-')[1]) - 1`.
- `variant = index === -1 ? exp.controlStrategy : exp.treatmentStrategies[index]`; missing → NotFound.
- Scope `'org'` → `organizationId = input.organizationId ?? exp.organizationId` (required); `'repo'` → `repositoryId = input.repositoryId` (required).
- `scopeWhere` = org: `and(eq(orgId), isNull(repositoryId))`; repo: `eq(repositoryId)`.
- `current` = latest active flow by `promotedAt desc` for that scope.
- `version = (current?.version ?? 0) + 1`.
- `metrics.recordPromotion(scope)`.
- Insert `activeFlows` with `{ organizationId, repositoryId, variant, version, promotedBy: input.promotedBy ?? 'admin', promotedAt: new Date(), previousId: current?.id ?? null }`.

### 9.2 `resolveActiveFlow(organizationId, repositoryId?)`

Repo flow first (`eq(repositoryId)`, `promotedAt desc`, limit 1); if none, org flow (`and(eq(orgId), isNull(repositoryId))`, `promotedAt desc`, limit 1). Returns flow or `null`.

### 9.3 `revertActiveFlow(id)`

Requires flow and `flow.previousId`; inserts new row with `variant: prev.variant`, `version: flow.version + 1`, `promotedBy: 'revert'`, `previousId: flow.id`.

### 9.4 `recordActiveFlowRun(input)` — upsert

Insert into `activeFlowRuns`; `onConflictDoUpdate` target `[activeFlowId, repositoryFullName, prNumber]`, set all telemetry fields (`verdict, complianceScore, efficiencyScore, coverageScore, latencyMs, promptTokens, completionTokens, toolCalls, flow`).

### 9.5 `foldHumanDecision(repositoryFullName, prNumber, action, humanAccepted, revisionCount)`

Update `activeFlowRuns` where `repositoryFullName` + `prNumber`; set `{ humanDecision: action, humanAccepted, revisionCount, ...(action === 'approve' ? { acceptedAt: new Date() } : {}) }`.

---

## 10. `benchmarks.processor.ts`

BullMQ `benchmarks` worker. `process(job)` simply `await experimentsService.runBenchmarkJob(job.data.benchmarkJobId)`. Job data: `{ benchmarkJobId, experimentId, organizationId }`. All real logic is in `ExperimentsService.runBenchmarkJob` (below).

---

## Supporting file details needed for exact formulas

### A. `compliance.ts` (exact)

```ts
clampScore(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

toVerdict(value) {
  if (value === 'pass') return AuditVerdict.PASS;
  if (value === 'fail') return AuditVerdict.FAIL;
  return AuditVerdict.WARNING;
}

extractJsonObject(raw) {
  const fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  const candidate = fence ? fence[1] : raw;
  const match = candidate.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

parseComplianceJson<T>(raw) { const obj = extractJsonObject(raw); return obj === null ? null : (obj as T); }

scoreGuidelines(activeCount, violatedCount) {
  if (activeCount <= 0) return null;
  const passed = Math.max(0, activeCount - violatedCount);
  return clampScore((passed / activeCount) * 100);
}
```

### B. `diff-parser.ts` (exact)

`extractChangedFilePaths(diffContent)` — regex `/^\+\+\+ b\/(.+)$/gm` then fallback `/^--- a\/(.+)$/gm`, skip `/dev/null`, return de-duplicated `Set`.
`formatChangedFilesForPrompt(changedFiles)` — empty → `'(No file contents provided)'`; else `Object.entries().map(([path, content]) => '### File: ' + path + '\n```\n' + content + '\n```').join('\n\n')`.

### C. `audit-persistence.ts` (exact)

`persistAudit(record, scopeViolation?)` inserts `ai_audits` with `{ ...record, completedAt: new Date() }` and returns `{ id }`. If `record.scopeCreepDetected && scopeViolation`, inserts `scope_violations` `{ auditId, violationType: 'loc_explosion', filePath, description, actualLoc, expectedLoc }`.

### D. `experiments.service.ts` — bucketing, run recording, report, benchmark, promotion decision

#### D.1 `resolveArm(organizationId, prNumber, repositoryFullName?)` — FNV-1a bucketing (exact)

```ts
const exp = await resolveExperiment(organizationId);   // null if disabled or none running
if (!exp) return null;

const key = `${repositoryFullName ?? organizationId}:${prNumber}`;
const bucket = hashBucket(key) % 100;                  // hashBucket already returns 0..99
if (bucket >= exp.rolloutPercent) return null;          // rollout gate

const armCount = 1 + (exp.treatmentStrategies?.length ?? 0);
const armIndex = hashBucket(`${key}:arm`) % armCount;
const strategy = armIndex === 0 ? exp.controlStrategy : exp.treatmentStrategies[armIndex - 1];

return {
  experimentId: exp.id,
  variantId: armIndex === 0 ? 'control' : `treatment-${armIndex}`,
  strategy,
};
```

- Hash input for rollout: `` `${repositoryFullName ?? organizationId}:${prNumber}` ``.
- Hash input for arm: `` `${key}:arm` `` (i.e. `repo:pr:arm`).
- Arm selection: `armIndex = hashBucket(key+':arm') % armCount`; `0` → control, `k` → `treatmentStrategies[k-1]`, `variantId = 'treatment-{k}'`.
- Rollout: `bucket = hashBucket(key) % 100`; excluded when `bucket >= rolloutPercent`.

`resolveExperiment(organizationId)` — returns null unless enabled; prefers org-scoped `status === 'running'` (newest `createdAt`), else global (`organizationId IS NULL`, `status === 'running'`).

`isEnabled()` — persisted setting `'experiments_enabled'` first, else env `EXPERIMENTS_ENABLED === 'true'`.

#### D.2 Constants

```ts
DEFAULT_METRICS_WEIGHTS = { accuracy: 0.35, quality: 0.35, acceptance: 0.15, speed: 0.075, cost: 0.075 };
create() defaults: rolloutPercent ?? 0, minSampleSize ?? 50, status 'draft'
benchmark blend uses ranking weight: exp.metricsWeights.ranking ?? 0.2
```

#### D.3 `recordRun(input)` — dedup/re-audit semantics

- One observation per PR: if `repositoryFullName` present, look for existing `experiment_runs` row with `(experimentId, repositoryFullName, prNumber)`; if found, return early (ignore re-audits).
- Backfills human decision: latest `review_decisions` row for `(repositoryFullName, prNumber)`; `humanAccepted = decisionToAccepted(action)`, `revisionCount`, `acceptedAt = action === 'approve' ? createdAt : null`.
- Insert `experiment_runs` row (fields: `experimentId, variantId, auditId, prNumber, vendor, modelId, repositoryFullName, strategySnapshot, verdict, complianceScore, efficiencyScore, coverageScore, latencyMs, promptTokens ?? null, completionTokens ?? null, agreedWithInline, parseOk, humanDecision, humanAccepted, revisionCount, acceptedAt`).
- `metrics.recordExperimentRun(variantId, verdict)` and `metrics.recordReviewCosts(latencyMs, promptTokens ?? 0, completionTokens ?? 0, costUsdOf(modelId, promptTokens ?? 0, completionTokens ?? 0))`.

#### D.4 `getReport(id)` — composite score, per-arm stats, winner (exact)

Per-run composite sub-signals (then `composeScore` with `exp.metricsWeights`, then `composite = mean(compositeVals)`, `compositeCI = normCI(compositeVals)`, `compositeSd = sd(compositeVals)`):

```
maxLatency   = max over arms of (mean(latency) ?? 0), seeded 1
pricedAnywhere = any arm costUsd > 0
maxCostUsd   = pricedAnywhere ? max(arm costUsd, seed 0) : 0
maxTokens    = max(arm promptTokens + completionTokens, seed 1)

accuracy  = complianceScore ?? (agreedWithInline != null ? (agreedWithInline ? 100 : 0) : null)
quality   = mean of [efficiencyScore, coverageScore] (non-null), else null
acceptance= humanAccepted != null ? (humanAccepted ? 100 : 0) : null
speed     = latencyMs != null ? clamp01(1 − latencyMs/maxLatency)·100 : null
cost      = runCost != null && pricedAnywhere  → clamp01(1 − runCost/maxCostUsd)·100
            runCost == null && !pricedAnywhere → clamp01(1 − runTokens/maxTokens)·100
            else null
```

Arm-level display sub-scores:

```
accuracy  = avgCompliance ?? (agreedRate != null ? agreedRate·100 : null)
quality   = mean of [avgEfficiency, avgCoverage] (non-null)
acceptance= acceptanceRate·100
speed     = avgLatencyMs != null ? clamp01(1 − avgLatencyMs/maxLatency)·100 : null
cost      = pricedAnywhere ? (pricedRuns>0 ? clamp01(1 − costUsd/maxCostUsd)·100 : null)
                            : clamp01(1 − totalTokens/maxTokens)·100
minSampleReached = samples >= exp.minSampleSize
acceptanceCI = wilsonCI(accepted, decided)
```

Per-treatment comparison (against control) + Holm correction:

```
compositeDelta = composite − control.composite
seComposite    = sqrt(compositeSd²/compositeN + control.compositeSd²/control.compositeN)
compositeP     = twoSidedPFromZ(compositeDelta / seComposite)   (if seComposite > 0)
acceptanceDelta= acceptanceRate − control.acceptanceRate
seAcceptance   = sqrt(rate·(1−rate)/max(1,decided) + controlRate·(1−controlRate)/max(1,control.decided))
acceptanceChiSquare = chiSquareIndependence(control.accepted, control.decided, s.accepted, s.decided)

compositeAdj  = holmCorrection([...compositeP ?? NaN])
acceptanceAdj = holmCorrection([...acceptanceChiSquare.pValue])

compositeVerdict = (delta != null && se != null && finite(compositePAdjusted) && compositePAdjusted < 0.05)
                   ? deltaVerdict(delta, se) : 'inconclusive'

acceptancePrepro = !chiSquare.valid ? 'insufficient'
                   : acceptancePAdjusted < 0.05 ? 'pass' : 'fail'
acceptanceVerdict = acceptancePrepro === 'pass' && delta != null && se != null
                    ? deltaVerdict(acceptanceDelta, seAcceptance) : 'inconclusive'
```

Winner (the `recommendation` field) = `selectWinner(arms)` — a treatment is recommended only when it has `minSampleReached` AND a non-null composite AND `vsControl.compositeVerdict === 'better'` (Holm-corrected p < 0.05, then `deltaVerdict`). Highest composite wins; `null` → keep control.

`getReport` caveat text (verbatim, single string, spaces as in source):

```
Speed and cost are normalized against the largest values seen so far in this experiment, so composite scores and their CIs are relative rankings whose baselines drift as more audits arrive — not fixed-property intervals. Winner rule (pre-registered): a treatment is recommended only when it has reached minSampleSize AND its Holm-corrected composite p-value is < 0.05 versus control (multiple-comparison corrected across all treatments). Acceptance is screened by a Yates-corrected chi-square test with the same Holm correction, then the two-proportion delta CI. "Min sample reached" is a configured target, not a statistical power computation.
```

#### D.5 `runBenchmarkJob(benchmarkJobId)` (called by `benchmarks.processor`)

- Load job; `status === 'cancelled'` → return.
- Set status `running`, `startedAt`.
- `signal = abortControllers.get(benchmarkJobId)?.signal`.
- `variants = [{ variantId: 'control', strategy: controlStrategy }, ...treatmentStrategies.map((s,i) => ({ variantId: 'treatment-' + (i+1), strategy: s }))]`.
- For each variant (break if `signal?.aborted`): `flowRunner.run(strategy, { prTitle: snapshot?.prTitle ?? 'PR ' + (snapshot?.prNumber ?? 'benchmark'), diffContent: snapshot?.diffContent ?? '', taskDescription: snapshot?.taskDescription, guidelines: flowGuidelines }, signal)`.
- Insert `experiment_runs` row per variant: `{ experimentId, variantId, auditId: null, prNumber: snapshot?.prNumber ?? 0, vendor, modelId, repositoryFullName: snapshot?.repositoryFullName ?? null, strategySnapshot, source: 'benchmark', inputSnapshot: snapshot, toolCalls: outcome.toolCalls, verdict, complianceScore, efficiencyScore, coverageScore, latencyMs, promptTokens, completionTokens, agreedWithInline: null, parseOk }`.
- On abort → status `cancelled`; on success → status `completed`, `recordBenchmarkRun('completed')`, notify `benchmark_completed`; on error (non-abort) → status `failed` + `error`, `recordBenchmarkRun('failed')`, notify `benchmark_failed`.
- `finally` → delete abort controller.

#### D.6 `getBenchmarkReport(experimentId)` — blended final score + benchmark winner

- Runs = `experiment_runs` where `experimentId` and `source === 'benchmark'`.
- Rankings = `admin_rankings` for experiment; normalized per `repositoryFullName + '#' + prNumber` group via `normalizeRankings`, averaged per variant.
- `composite = mean of [avgCompliance, avgEfficiency, avgCoverage]` (non-null parts).
- `rankingScore = mean of rankVals`.
- `finalScore = blendFinalScore(composite, rankingScore, exp.metricsWeights.ranking ?? 0.2)`.
- Winner = `pickHighestScore` on `finalScore` (NOT significance-gated).
- Caveat (verbatim):
  ```
  Benchmark runs are deliberate (self-selected inputs), so their scores are side-by-side comparisons, not randomized live traffic. The winner is the highest blended final score (automated composite blended with the admin ranking vector); it is not significance-gated.
  ```

### E. `shared-types` (exact enums/types used)

```ts
enum AuditVerdict { PASS = 'pass', FAIL = 'fail', WARNING = 'warning' }
type AuditEngine = 'inline' | 'sdk' | 'deepseek';
type PromptVariant = 'baseline' | 'json' | 'cot' | 'few-shot';
type FlowType = 'sequential' | 'orchestrator';
type ModelVendor = 'deepseek' | 'claude' | 'gemini';
type ReviewDecisionAction = 'approve' | 'revise' | 'cancel';
type ReviewDeciderRole = 'author' | 'reviewer' | 'admin';
interface AuditStrategy {
  engine: AuditEngine; vendor: ModelVendor; modelId: string;
  temperature: number; maxTokens: number; promptVariant: PromptVariant;
  flow?: FlowType; toolChain?: ToolChain; flowGraph?: FlowGraphSpec;
}
interface MetricsWeights { accuracy; quality; acceptance; speed; cost; ranking?: number }
```

`MODEL_CATALOG` (report baseline = `deepseek-v4-pro`): `deepseek-v4-pro`(pro), `deepseek-v4-flash`(flash), `deepseek-chat`(base), `deepseek-reasoner`(reasoner), `claude-sonnet-4-20250514`(pro), `claude-haiku-4-5-20251001`(flash), `claude-opus-4-20250514`(pro), `gemini-2.0-flash`(flash), `gemini-2.0-pro`(pro).

---

## Porting checklist — distinct functions to reimplement

**Graph / orchestration**
1. `ReviewState` shape (all 22 annotations) + reducers.
2. `buildReviewGraph` (8 nodes, conditional edges, `interruptBefore: ['humanGate','testHumanGate']`, MemorySaver checkpointer).
3. 5 conditional routers (`afterHumanGate`, `afterReviewAgent`, `afterPostToGitHub`, `afterTestGenAgent`, `afterTestHumanGate`).
4. `fetchFileContent` (GitHub contents API).
5. `reviewAgentNode` (ReAct loop, `toolCallCount < 10`, message replay, prompts).
6. `testGenAgentNode` (ReAct loop, `testToolCallCount < 8`, prompts).
7. `reviewTestsNode` (single-shot critic, prompts).
8. `setGraphDependencies`.

**Review worker**
9. 4 job handlers (`processAnalyzeJob`, `processReviseJob`, `processPostJob`, `processTestPostJob`).
10. `deriveTestPath` + the test-post summary comment template.

**GitHub write client**
11. `postReview`, `postComment`, `commitFileToBranch`, `getDiff`, `updateComment`.

**DeepSeek transport**
12. `postDeepSeek` (non-streaming request/response/usage/error).
13. `callDeepSeekChat`, `callDeepSeekWithTools`, `callDeepSeekWithRawTools`, `callDeepSeekStreaming` (SSE + tool-call accumulation).

**Audit pipeline**
14. `processInline` (regex matching, verdict, scope creep, efficiency formula).
15. `computeInlineVerdict` / `computeAgreedWithInline`.
16. `processViaSDK` (Claude Agent SDK harness).
17. `processViaDeepSeek` (DeepSeek engine).
18. `buildAuditPrompt` + `buildPromptForStrategy` (baseline/json/cot/few-shot).
19. `processWithStrategy` + `processViaFlow` + top-level engine selection.
20. `EngineOutput` JSON shape + `AuditOutcome`.

**Shared helpers**
21. `clampScore`, `toVerdict`, `extractJsonObject`, `parseComplianceJson`, `scoreGuidelines`.
22. `extractChangedFilePaths`, `formatChangedFilesForPrompt`.
23. `persistAudit`.

**Statistics**
24. `hashBucket` (FNV-1a), `costUsdOf` + `MODEL_PRICING`, `clamp01`, `composeScore`.
25. `mean`, `sd`, `normCI`, `wilsonCI`, `deltaVerdict`, `twoSidedPFromZ`/`erfcApprox`.
26. `normQuantile` (Acklam), `bonferroniCorrection`, `holmCorrection`, `sampleSizeForProportions`.
27. `tokenize`, `precisionRecallF1`, `jaccardSimilarity`, `levenshteinDistance`, `editSimilarity`.
28. `sampleVariance`, `pooledStd`, `cohensD`.
29. `logGamma`, `betacf`, `regularizedIncompleteBeta`, `welchTTest`.
30. `gser`/`gcf`/`gammp`, `chiSquarePValue`, `twoProportionZTest`, `meanCI`, `chiSquareIndependence`.
31. `normalizeRankScore`, `normalizeRankings`, `blendFinalScore`, `pickHighestScore`.

**Experiments / promotion**
32. `resolveExperiment`, `resolveArm` (rollout + arm bucketing), `recordRun` (dedup + backfill).
33. `getReport` (composite + sub-scores + Holm correction + `selectWinner`).
34. `enqueueBenchmark`, `runBenchmarkJob`, `getBenchmarkReport`, `upsertRankings`.
35. `promote`, `resolveActiveFlow`, `revertActiveFlow`, `recordActiveFlowRun`, `foldHumanDecision`, `listActiveFlowRuns`.
36. `benchmarks.processor` delegation shim.
