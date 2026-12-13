/**
 * Host half of dsh-git-commit-panel: the workspace gate, the git verbs, and
 * the AI commit-message call. The browser may only act on a registered
 * workspace root — that canonicalization is this module's security boundary,
 * and every route handler funnels through it.
 *
 * The commit-message prompt asks for one Conventional Commit subject line,
 * type and scope in English, a subject under 72 characters, and no
 * explanation of the reasoning.
 *
 * @module dsh-git-commit-panel/host/service
 */
import { realpath, stat } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-subprocess';
import type {} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-agent-default-model';
import type {} from '@deepseek-ai/dsh-workspace';
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type {
  CommitRequest,
  CommitResult,
  DiffPayload,
  DiffRequest,
  FileChange,
  GenerateMessageRequest,
  GenerateMessageResult,
  GitCommitError,
  GitCommitErrorCode,
  RepoStatus,
  StatusRequest,
} from '../types.ts';
import { GitCommandError, GitRunner, readDiff, readStatus, tail } from './git.ts';

/** Prompt budget: changed-file rows and diff characters sent to the model. */
const MAX_PROMPT_FILES = 30;
const MAX_PROMPT_FILE_CHARS = 80;
const MAX_PROMPT_DIFF_FILES = 10;
const MAX_PROMPT_DIFF_CHARS = 12_000;
const MAX_PROMPT_DIFF_CHARS_PER_FILE = 2_000;
const MAX_COMMIT_MESSAGE_CHARS = 1_000;
const MAX_HINT_CHARS = 500;

/**
 * Output budget for one draft. A Conventional Commit subject plus a short body
 * fits well inside this, and the headroom keeps a verbose model from stopping
 * mid-sentence.
 */
const MAX_COMPLETION_TOKENS = 1_024;

/**
 * Attempts per draft. The second attempt only covers a degenerate completion
 * (a normal stop with no text), which a fresh request can fix.
 */
const DRAFT_ATTEMPTS = 2;

/** A Conventional Commit subject; anything else is retried/refused rather than committed blindly. */
const CONVENTIONAL_COMMIT_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([\w./@ -]+\))?!?: .{1,120}$/;

/** Default diff body requested by the panel before it posts to the model. */
const DIFF_FOR_PROMPT_BYTES = 200 * 1024;

/** Outcome of the workspace gate. */
export type GateResult =
  | { ok: true; canonical: string }
  | { ok: false; error: GitCommitError };

/** Canonicalize a caller-supplied workspace path, requiring a registered workspace. */
export type WorkspaceGate = (path: string) => Promise<GateResult>;

/** One handled failure carrying the machine code the route envelope reports. */
export class ServiceError extends Error {
  constructor(readonly code: GitCommitErrorCode, message: string, readonly detail?: string) {
    super(message);
    this.name = 'ServiceError';
  }

  /** The wire error this exception projects to. */
  toError(): GitCommitError {
    const error: GitCommitError = { code: this.code, message: this.message };
    if (this.detail !== undefined && this.detail !== '') error.detail = this.detail;
    return error;
  }
}

/** Assembled reply from one draft call, including why it stopped. */
interface DraftReply {
  /** Visible text, trimmed; empty when the model produced none. */
  text: string;
  /** Terminal finish kind reported by the runtime, or `none` when it said nothing. */
  finish: string;
  /** Reported output tokens, when the route accounts them. */
  outputTokens: number | null;
}

/** Render a text-less reply as an operator-readable error detail. */
function describeEmptyDraft(provider: string, model: string, reply: DraftReply | null): string {
  const finish = reply?.finish ?? 'none';
  const tokens = reply?.outputTokens === null || reply?.outputTokens === undefined ? 'unknown' : reply.outputTokens;
  return `${provider}/${model} returned no text (finish=${finish}, outputTokens=${tokens})`;
}

/** Remote-neutral facts the service needs from the host composition. */
export interface GitCommitServiceOptions {
  /** Canonicalize + authorize a workspace path. */
  gate: WorkspaceGate;
  /** Milliseconds a generate call may run. */
  generateTimeoutMs?: number;
}

/**
 * The plugin's host service: git verbs plus the AI commit-message call.
 * Constructed once per mounted plugin row and shared by every route.
 */
export class GitCommitService {
  private readonly git: GitRunner;

  constructor(
    private readonly ctx: Context,
    private readonly options: GitCommitServiceOptions,
  ) {
    this.git = new GitRunner(ctx);
  }

  /**
   * Read one workspace's repository status.
   * @param request - the requested workspace path.
   * @param signal - cancellation.
   * @returns the status, or null when the workspace is not a repository.
   */
  async status(request: StatusRequest, signal?: AbortSignal): Promise<RepoStatus | null> {
    const canonical = await this.gated(request.path);
    return await readStatus(this.git, canonical, signal);
  }

  /**
   * Read a bounded unified diff of one workspace.
   * @param request - workspace, optional path restriction, staged choice, byte cap.
   * @param signal - cancellation.
   * @returns the patch payload.
   */
  async diff(request: DiffRequest, signal?: AbortSignal): Promise<DiffPayload> {
    const { canonical, root } = await this.gatedRepository(request.path, signal);
    void canonical;
    return await readDiff(
      this.git,
      root,
      { staged: request.staged === true, paths: request.paths, maxBytes: request.maxBytes },
      signal,
    );
  }

  /**
   * Generate one Conventional Commit message for the workspace's changes.
   * @param request - workspace, optional path restriction/staged choice/locale/hint.
   * @param signal - cancellation following the HTTP request's lifetime.
   * @returns the message with the model identity that produced it.
   */
  async generateCommitMessage(request: GenerateMessageRequest, signal?: AbortSignal): Promise<GenerateMessageResult> {
    const { canonical, root } = await this.gatedRepository(request.path, signal);
    const { provider, model } = this.resolveSelection(request);

    const status = await readStatus(this.git, canonical, signal);
    if (status === null) {
      throw new ServiceError('not-a-repository', 'The workspace is not inside a git repository.');
    }
    const staged = request.staged === true;
    const selected = selectFiles(status.files, request.paths, staged);
    if (selected.length === 0) {
      throw new ServiceError('nothing-to-commit', staged
        ? 'There are no staged changes to describe.'
        : 'There are no unstaged changes to describe.');
    }

    const diffs = await this.collectDiffs(root, selected, staged, signal);
    const prompt = buildCommitMessagePrompt({
      branch: status.branch,
      locale: request.locale,
      files: selected,
      diffs,
      hint: request.hint,
    });

    // A reply that is text but not a usable subject is retried once with the
    // rejected draft quoted back, so a chatty model gets a chance to correct
    // itself before the panel reports failure.
    const attempts: string[] = [prompt];
    let message = '';
    let validated: string | null = null;
    for (let attempt = 0; attempt < DRAFT_ATTEMPTS && validated === null; attempt += 1) {
      message = await this.complete(provider, model, attempts[attempt] ?? prompt, signal);
      validated = validateGeneratedCommitMessage(message);
      if (validated === null && signal?.aborted !== true) {
        this.reportDraftFailure(
          provider,
          model,
          new ServiceError(
            'model-failed',
            'The model did not return a usable Conventional Commit message.',
            tail(message, 200),
          ),
        );
        if (attempt === 0) {
          attempts.push(
            `${prompt}\n\nYour previous reply was not a usable Conventional Commit subject:\n${tail(message, 300)}\nReply again with the commit message text only: one Conventional Commit subject line, optionally followed by a short body.`,
          );
        }
      }
    }
    if (validated === null) {
      // The raw reply stays in the host log (reportDraftFailure above) but is
      // not sent to the panel: it is frequently an echo of the previous commit
      // message or of the instruction, and the user has no use for it.
      throw new ServiceError(
        'model-failed',
        'The model did not return a usable Conventional Commit message.',
      );
    }
    return { message: validated, provider, model };
  }

  /**
   * Stage (optionally), commit, and optionally push one workspace.
   * @param request - workspace, message, stageAll, push.
   * @param signal - cancellation.
   * @returns the created commit and whether the push leg ran.
   */
  async commit(request: CommitRequest, signal?: AbortSignal): Promise<CommitResult> {
    const { root } = await this.gatedRepository(request.path, signal);
    const message = request.message.trim().slice(0, MAX_COMMIT_MESSAGE_CHARS);
    if (message === '') {
      throw new ServiceError('bad-request', 'A commit message is required.');
    }

    if (request.stageAll) {
      await this.git.must(['add', '--all', '--', '.'], root, signal);
    }

    const staged = await this.git.run(
      ['diff', '--cached', '--name-only', '-z'],
      root,
      signal,
    );
    if (staged.exitCode !== 0) {
      throw new ServiceError('git-failed', 'Could not inspect the index.', tail(staged.stderr, 400));
    }
    if (staged.stdout.split('\0').every((entry) => entry === '')) {
      throw new ServiceError('nothing-to-commit', 'Nothing is staged, so there is nothing to commit.');
    }

    const committed = await this.git.run(['commit', '-m', message], root, signal);
    if (committed.exitCode !== 0) {
      throw new ServiceError(
        'git-failed',
        'git commit failed.',
        tail(committed.stderr.trim() || committed.stdout.trim(), 600),
      );
    }

    const head = await this.git.must(['rev-parse', 'HEAD'], root, signal);
    const subject = await this.git.must(['log', '-1', '--pretty=%s'], root, signal);
    const branchResult = await this.git.run(['symbolic-ref', '--short', '-q', 'HEAD'], root, signal);
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null;

    const result: CommitResult = {
      commit: head.stdout.trim(),
      subject: subject.stdout.trim(),
      branch,
      pushed: false,
    };
    if (request.push === true) {
      const pushDetail = await this.push(root, signal);
      result.pushed = true;
      result.pushDetail = pushDetail;
    }
    return result;
  }

  /**
   * Push the current branch to its upstream.
   * @param root - repository top level.
   * @param signal - cancellation.
   * @returns the human-readable push summary (git's own stderr/stdout tail).
   */
  async push(root: string, signal?: AbortSignal): Promise<string> {
    const upstream = await this.git.run(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      root,
      signal,
    );
    if (upstream.exitCode !== 0) {
      throw new ServiceError(
        'push-failed',
        'The current branch has no upstream, so it cannot be pushed automatically.',
        'Set one with: git push -u <remote> <branch>',
      );
    }
    const pushed = await this.git.run(['push'], root, signal);
    if (pushed.exitCode !== 0) {
      throw new ServiceError(
        'push-failed',
        'git push failed.',
        tail(pushed.stderr.trim() || pushed.stdout.trim(), 600),
      );
    }
    return tail(pushed.stderr.trim() || pushed.stdout.trim() || `pushed to ${upstream.stdout.trim()}`, 300);
  }

  /**
   * Resolve the provider/model the drafting call runs on.
   *
   * A caller-supplied pair is honoured only when an adapter is registered for
   * that provider, so a browser cannot name an unroutable route. Everything
   * else falls back to the deployment's default selection — the same one a
   * freshly created agent starts on.
   */
  private resolveSelection(request: GenerateMessageRequest): { provider: string; model: string } {
    const requestedProvider = request.provider?.trim() ?? '';
    const requestedModel = request.model?.trim() ?? '';
    if (requestedProvider !== '' && requestedModel !== '' && this.hasAdapter(requestedProvider)) {
      return { provider: requestedProvider, model: requestedModel };
    }

    const selection = this.ctx.agentDefaultModel.currentSelection();
    const provider = selection.provider?.trim() ?? '';
    const model = selection.model?.trim() ?? '';
    if (provider === '' || model === '') {
      throw new ServiceError('model-unavailable', 'No default model is configured for this deployment.');
    }
    if (requestedProvider !== '' && !this.hasAdapter(requestedProvider)) {
      this.ctx.logger.warn(
        `dsh-git-commit-panel: no adapter for provider "${requestedProvider}"; using ${provider}/${model}`,
      );
    }
    return { provider, model };
  }

  /** Whether an LLM adapter is currently registered for one provider route. */
  private hasAdapter(provider: string): boolean {
    return this.ctx.llm.listProviders().some((info) => info.id === provider);
  }

  /** Canonicalize + authorize a workspace path. */
  private async gated(path: string): Promise<string> {
    const gate = await this.options.gate(path);
    if (!gate.ok) throw new ServiceError(gate.error.code, gate.error.message, gate.error.detail);
    return gate.canonical;
  }

  /** Canonicalize + authorize a workspace path and resolve its repository top level. */
  private async gatedRepository(path: string, signal?: AbortSignal): Promise<{ canonical: string; root: string }> {
    const canonical = await this.gated(path);
    const result = await this.git.run(['rev-parse', '--show-toplevel'], canonical, signal);
    if (result.exitCode !== 0) {
      throw new ServiceError('not-a-repository', 'The workspace is not inside a git repository.');
    }
    const root = result.stdout.trim();
    if (root === '') {
      throw new ServiceError('not-a-repository', 'The workspace is not inside a git repository.');
    }
    return { canonical, root };
  }

  /** Read one diff per selected file, bounded per file and in total. */
  private async collectDiffs(
    root: string,
    files: readonly FileChange[],
    staged: boolean,
    signal?: AbortSignal,
  ): Promise<{ path: string; patch: string }[]> {
    const out: { path: string; patch: string }[] = [];
    for (const file of files.slice(0, MAX_PROMPT_DIFF_FILES)) {
      signal?.throwIfAborted();
      if (file.kind === 'untracked') {
        // An untracked file has no diff against the index; the file list is
        // its only signal, which the prompt states explicitly.
        out.push({ path: file.path, patch: '(new untracked file; no diff available)' });
        continue;
      }
      const payload = await readDiff(
        this.git,
        root,
        { staged, paths: [file.path], maxBytes: Math.max(DIFF_FOR_PROMPT_BYTES, MAX_PROMPT_DIFF_CHARS_PER_FILE) },
        signal,
      );
      out.push({ path: file.path, patch: payload.patch });
    }
    return out;
  }

  /**
   * One non-streaming model call assembled from the streaming API.
   *
   * Two facts of the DeepSeek adapter shape this call. When the caller omits
   * `reasoningEffort` and the provider sets no default, the adapter turns
   * thinking on at `high`, and thinking tokens are billed against `maxTokens`;
   * a diff worth thinking about can then spend the whole budget before the
   * first visible token, which arrives as an ordinary `max-tokens` stop with no
   * text at all. A commit subject needs no chain of thought, so the call asks
   * for the least effort the resolved route offers, and treats a budget that
   * still ran out as its own failure instead of an empty reply.
   *
   * The call is bounded by its own deadline and by the caller's lifetime, so a
   * browser that navigated away does not leave a provider request running.
   */
  private async complete(
    provider: string,
    model: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const controller = new AbortController();
    const timeoutMs = this.options.generateTimeoutMs ?? 60_000;
    const timer = setTimeout(
      () => controller.abort(new Error('commit message generation timed out')),
      timeoutMs,
    );
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const reasoningEffort = await this.quietReasoningEffort(provider, model, controller.signal);
      let reply: DraftReply | null = null;
      for (let attempt = 0; attempt < DRAFT_ATTEMPTS; attempt += 1) {
        reply = await this.streamDraft(provider, model, prompt, reasoningEffort, controller.signal);
        if (reply.text !== '') return reply.text;
        // An empty reply from a depleted budget is not fixed by asking again.
        if (reply.finish === 'max-tokens') break;
      }
      throw new ServiceError(
        'model-failed',
        reply?.finish === 'max-tokens'
          ? 'The model used its whole output budget before writing a commit message.'
          : 'The model returned no text.',
        describeEmptyDraft(provider, model, reply),
      );
    } catch (error) {
      if (error instanceof ServiceError) {
        // A caller that navigated away is a cancellation, not a failure worth a
        // host log line.
        if (error.code === 'model-failed' && signal?.aborted !== true) {
          this.reportDraftFailure(provider, model, error);
        }
        throw error;
      }
      throw new ServiceError(
        'model-failed',
        'The model request failed.',
        tail(error instanceof Error ? error.message : String(error), 400),
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The lowest reasoning effort the exact route offers, so the draft does not
   * pay for hidden thinking. Routes that declare no reasoning levels leave the
   * option unset and keep the provider's own default.
   */
  private async quietReasoningEffort(
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<ReasoningEffortId | undefined> {
    try {
      const resolved = await this.ctx.llm.resolveModelInfo(provider, model, signal);
      // `off` when the route declares it; otherwise the least effort there is.
      // The efforts array is ordered least to greatest (dsh-llm), so falling
      // back to efforts[0] keeps thinking tokens off the draft's budget even
      // when a route cannot switch thinking off entirely.
      const efforts = resolved.reasoning?.efforts ?? [];
      return efforts.find((effort) => String(effort.id) === 'off')?.id ?? efforts[0]?.id;
    } catch {
      // Model metadata is advisory; an unresolvable route still gets the call.
      return undefined;
    }
  }

  /** One streamed call assembled into its text and terminal facts. */
  private async streamDraft(
    provider: string,
    model: string,
    prompt: string,
    reasoningEffort: ReasoningEffortId | undefined,
    signal: AbortSignal,
  ): Promise<DraftReply> {
    let text = '';
    const blocks: string[] = [];
    let finish = 'none';
    let outputTokens: number | null = null;
    const stream = this.ctx.llm.stream({
      provider,
      model,
      system: 'You write concise Conventional Commit messages. You answer with the commit message only.',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.2,
      maxTokens: MAX_COMPLETION_TOKENS,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      signal,
    });
    for await (const chunk of stream) {
      switch (chunk.type) {
        case 'text-delta':
          text += chunk.text;
          break;
        case 'block-end':
          // A route that only streams assembled blocks still yields its text.
          if (chunk.block.type === 'text') blocks.push(chunk.block.text);
          break;
        case 'usage':
          outputTokens = chunk.usage.outputTokens;
          break;
        case 'finish':
          finish = chunk.reason.kind;
          if (chunk.reason.kind === 'error') {
            // `EMPTY_RESPONSE` is the runtime's canonical code for a provider
            // that completed with nothing at all; repeating it is safe, so it
            // joins the "no text" retry instead of failing the draft outright.
            if (chunk.reason.failure.code === 'EMPTY_RESPONSE') {
              finish = 'empty-response';
              break;
            }
            throw new ServiceError('model-failed', 'The model call failed.', chunk.reason.failure.message);
          }
          if (chunk.reason.kind === 'aborted') {
            throw new ServiceError('model-failed', 'The model call was aborted.', chunk.reason.failure.message);
          }
          break;
        default:
          break;
      }
    }
    return { text: (text !== '' ? text : blocks.join('')).trim(), finish, outputTokens };
  }

  /** Mirror one failed draft to the host log the panel's console cannot reach. */
  private reportDraftFailure(provider: string, model: string, error: ServiceError): void {
    const detail = error.detail === undefined || error.detail === '' ? '' : ` — ${error.detail}`;
    this.ctx.logger.warn(
      `dsh-git-commit-panel: ${provider}/${model} draft failed: ${error.message}${detail}`,
    );
  }
}

/** Choose the files a generation request covers. */
function selectFiles(
  files: readonly FileChange[],
  paths: readonly string[] | undefined,
  staged: boolean,
): FileChange[] {
  const side = files.filter((file) => (staged ? file.staged : file.unstaged));
  if (paths === undefined || paths.length === 0) return side;
  const wanted = new Set(paths);
  return side.filter((file) => wanted.has(file.path));
}

/**
 * Build the commit-message prompt: a hard requirement block, the branch, the
 * language, the changed-file summary, and bounded diff excerpts.
 * @param input - branch, locale, files, diffs, optional user hint.
 * @returns the complete prompt text.
 */
export function buildCommitMessagePrompt(input: {
  branch: string | null;
  locale?: string | undefined;
  files: readonly FileChange[];
  diffs: readonly { path: string; patch: string }[];
  hint?: string | undefined;
}): string {
  const branch = input.branch?.trim() || '(detached or unborn)';
  const language = (input.locale ?? '').toLowerCase().startsWith('zh') ? 'Chinese' : 'English';
  const visible = input.files.slice(0, MAX_PROMPT_FILES);
  const omitted = Math.max(0, input.files.length - visible.length);
  const fileLines = visible.map((file) => {
    const from = file.from === undefined ? '' : ` (from ${file.from})`;
    const side = [file.staged ? 'staged' : '', file.unstaged ? 'unstaged' : ''].filter((part) => part !== '').join('+');
    return `- ${file.kind} ${file.path}${from} [${side || 'clean'}]`.slice(0, MAX_PROMPT_FILE_CHARS);
  });

  let diffBudget = MAX_PROMPT_DIFF_CHARS;
  const diffChunks: string[] = [];
  for (const diff of input.diffs) {
    if (diffBudget <= 0) break;
    const body = diff.patch.trim() === '' ? '(no textual diff)' : diff.patch.trim();
    const limit = Math.min(MAX_PROMPT_DIFF_CHARS_PER_FILE, diffBudget);
    const clipped = body.length <= limit ? body : `${body.slice(0, limit)}\n...diff truncated...`;
    const chunk = `--- ${diff.path}\n${clipped}`;
    diffChunks.push(chunk);
    diffBudget -= chunk.length;
  }

  const lines = [
    'Write exactly one Git commit message for the workspace changes below.',
    'Return only the commit message text.',
    '',
    'Hard requirements:',
    '- The first line must be a valid Conventional Commit subject.',
    '- Use one of: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert.',
    '- Keep the Conventional Commit type and optional scope in English.',
    `- Write the subject and any body in ${language}.`,
    '- Keep the subject under 72 characters.',
    '- Describe the change itself; never describe this instruction or your reasoning.',
    '- Do not wrap the message in quotes or code fences.',
    '',
    `Current branch: ${branch}`,
    `Current language: ${language}`,
    '',
    'Changed files:',
    fileLines.length > 0 ? fileLines.join('\n') : '- (no file summary available)',
  ];
  if (omitted > 0) lines.push(`- ... ${omitted} more changed files`);
  if (input.hint !== undefined && input.hint.trim() !== '') {
    lines.push('', 'Additional user intent (weigh it, do not quote it):', input.hint.trim().slice(0, MAX_HINT_CHARS));
  }
  lines.push('', 'Diff excerpts:', diffChunks.length > 0 ? diffChunks.join('\n\n') : '(no diff available)', '');
  return lines.join('\n');
}

/**
 * Strip model decorations, cap the length, and require a Conventional Commit
 * subject.
 *
 * A first line that is not a subject does not discard the reply while a later
 * line is a valid subject — chatty models routinely open with prose ("Here is
 * the commit message:") — so the subject is searched across all lines and the
 * message is rebuilt from it. Fullwidth colons and markdown bullets are
 * normalized first because Chinese-locale drafts often carry them.
 * @param raw - the model's raw reply.
 * @returns the usable message, or null when the reply is unusable.
 */
export function validateGeneratedCommitMessage(raw: string): string | null {
  const message = stripDecorations(raw).trim().slice(0, MAX_COMMIT_MESSAGE_CHARS).trim();
  if (message === '') return null;
  const lines = message.split(/\r?\n/);
  let subjectIndex = -1;
  let subject = '';
  for (let index = 0; index < lines.length; index += 1) {
    // Candidate subject: markdown bullet/quote decorations, fullwidth colons,
    // and a missing space after the colon are normalized before testing.
    const candidate = (lines[index] ?? '')
      .trim()
      .replace(/^[>*-]+\s*/, '')
      .replace(/：/, ':')
      .replace(/^((?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([\w./@ -]+\))?!?):(?=\S)/, '$1: ');
    if (CONVENTIONAL_COMMIT_RE.test(candidate)) {
      subjectIndex = index;
      subject = candidate;
      break;
    }
  }
  if (subjectIndex < 0) return null;
  const body = lines.slice(subjectIndex + 1).map((line) => line.replace(/\s+$/, '')).join('\n').trim();
  return body === '' ? subject : `${subject}\n\n${body}`;
}

/** Remove fences, a leading label, and wrapping quotes from a model reply. */
export function stripDecorations(raw: string): string {
  const trimmed = raw.trim();
  // A language tag is only recognized when it ends its line, so a single-line
  // fence whose subject starts with a word (`` ```feat: ... ``) keeps the word.
  const fenced = /^```(?:[a-zA-Z0-9_-]+\r?\n)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  const withoutFence = (fenced?.[1] ?? trimmed).trim();
  const commitTag = /<commit>([\s\S]*?)<\/commit>/.exec(withoutFence);
  const withoutTag = (commitTag?.[1] ?? withoutFence).trim();
  const withoutPrefix = withoutTag.replace(/^commit message:\s*/i, '').trim();
  if (
    (withoutPrefix.startsWith('"') && withoutPrefix.endsWith('"'))
    || (withoutPrefix.startsWith("'") && withoutPrefix.endsWith("'"))
  ) {
    return withoutPrefix.slice(1, -1);
  }
  return withoutPrefix;
}

/**
 * Build the workspace gate for one host composition.
 * @param ctx - context carrying the workspace registry.
 * @returns a gate that canonicalizes the path and requires registry membership.
 */
export function createWorkspaceGate(ctx: Context): WorkspaceGate {
  return async (path: string): Promise<GateResult> => {
    let canonical: string;
    try {
      canonical = await realpath(path);
    } catch {
      return { ok: false, error: { code: 'workspace-unknown', message: 'The path does not resolve on disk.' } };
    }
    try {
      const info = await stat(canonical);
      if (!info.isDirectory()) {
        return { ok: false, error: { code: 'workspace-unknown', message: 'The path is not a directory.' } };
      }
    } catch {
      return { ok: false, error: { code: 'workspace-unknown', message: 'The path does not resolve on disk.' } };
    }
    const match = ctx.workspaceRegistry.list().some((workspace) => samePath(workspace.path, canonical));
    if (!match) {
      return {
        ok: false,
        error: {
          code: 'workspace-unknown',
          message: 'The path is not a registered workspace.',
        },
      };
    }
    return { ok: true, canonical };
  };
}

/** Case-insensitive comparison on Windows, exact elsewhere. */
function samePath(left: string, right: string): boolean {
  if (left === right) return true;
  return process.platform === 'win32' && left.toLowerCase() === right.toLowerCase();
}

/** Project an arbitrary thrown value onto the route envelope's error shape. */
export function toWireError(error: unknown): GitCommitError {
  if (error instanceof ServiceError) return error.toError();
  if (error instanceof GitCommandError) {
    return { code: error.code, message: error.message, detail: error.detail ?? '' };
  }
  return {
    code: 'internal',
    message: 'The git operation failed unexpectedly.',
    detail: tail(error instanceof Error ? error.message : String(error), 400),
  };
}
