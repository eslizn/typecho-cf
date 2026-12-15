import { parseTaskEnvelope } from './envelope';
import { CORE_TASK_OWNER_ID, findTask, taskIdentity, type RegisteredTask } from './registry';
import type {
  TaskEnvelope,
  TaskExecutionContext,
  TaskResult,
  TaskHandler,
} from './types';
import type { TaskDispatchRuntime } from './runtime';

export const TASK_GLOBAL_MAX_IN_FLIGHT = 16;
const DEFAULT_RETRY_DELAY_SECONDS = 5;
const MAX_RETRY_DELAY_SECONDS = 300;
/** Upper bound for handler-requested delays; larger values use the backoff. */
const MAX_REQUESTED_RETRY_DELAY_SECONDS = 86_400;
const MAX_LOG_TEXT_LENGTH = 512;

export interface TaskMessageLike {
  body: unknown;
  attempts?: number;
  ack(): void | Promise<void>;
  retry(options?: { delaySeconds?: number }): void | Promise<void>;
}

class TaskTimeoutError extends Error {
  readonly handlerCompletion: Promise<void>;

  constructor(handlerCompletion: Promise<void>) {
    super('task execution timed out');
    this.name = 'TaskTimeoutError';
    this.handlerCompletion = handlerCompletion;
  }
}

interface MessageFinalizer {
  ack(): Promise<void>;
  retry(delaySeconds: number): Promise<void>;
}

function createMessageFinalizer(message: TaskMessageLike): MessageFinalizer {
  let actionTaken = false;
  let actionInFlight: Promise<void> | undefined;

  const once = (action: () => void | Promise<void>): Promise<void> => {
    if (actionTaken) return Promise.resolve();
    if (actionInFlight) return actionInFlight;

    const pending = Promise.resolve()
      .then(action)
      .then(
        () => {
          actionTaken = true;
          actionInFlight = undefined;
        },
        (error: unknown) => {
          // A failed delivery-control call did not complete the action. Keep
          // the finalizer usable so the caller can attempt a fallback retry.
          actionInFlight = undefined;
          throw error;
        },
      );
    actionInFlight = pending;
    return pending;
  };

  return {
    ack: () => once(() => message.ack()),
    retry: delaySeconds => once(() => message.retry({ delaySeconds })),
  };
}

function attemptNumber(message: TaskMessageLike): number {
  return typeof message.attempts === 'number'
    && Number.isSafeInteger(message.attempts)
    && message.attempts > 0
    ? message.attempts
    : 1;
}

function retryDelay(attempt: number, requested?: unknown): number {
  if (
    typeof requested === 'number'
    && Number.isSafeInteger(requested)
    && requested >= 0
    && requested <= MAX_REQUESTED_RETRY_DELAY_SECONDS
  ) {
    return requested;
  }
  const exponent = Math.min(Math.max(attempt - 1, 0), 6);
  return Math.min(MAX_RETRY_DELAY_SECONDS, DEFAULT_RETRY_DELAY_SECONDS * (2 ** exponent));
}

function safeText(value: string): string {
  return value
    .replace(/((?:authorization)\s*[:=]\s*(?:(?:bearer|basic|digest|token)\s+)?)[^\s,;]+/gi, '$1[redacted]')
    .replace(/((?:password|passphrase|secret|token|cookie|authorization|csrf|payload|headers?|credential|bearer|auth[_-]?code|(?:api|access|private|signing|encryption|client)[_-]?key|(?<![a-z0-9])key)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .slice(0, MAX_LOG_TEXT_LENGTH);
}

function isSensitiveKey(key: string): boolean {
  return /password|passphrase|secret|token|cookie|authorization|csrf|payload|headers?|credential|bearer|auth[_-]?code|(?:api|access|private|signing|encryption|client)[_-]?key/i.test(key)
    || /^key$/i.test(key);
}

function safeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[truncated]';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return safeText(value);
  if (Array.isArray(value)) return value.slice(0, 20).map(item => safeLogValue(item, depth + 1));
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!isSensitiveKey(key)) result[key] = safeLogValue(item, depth + 1);
    }
    return result;
  }
  return `[${typeof value}]`;
}

function structuredTaskLog(
  event: string,
  envelope: TaskEnvelope,
  attempt: number,
  fields: Record<string, unknown> = {},
): void {
  // Deliberately omit payload, idempotencyKey, options and error text. Those
  // values may contain credentials or user data; only task metadata is logged.
  const sanitizedFields = safeLogValue(fields);
  console.log(JSON.stringify({
    ...(sanitizedFields !== null
      && typeof sanitizedFields === 'object'
      && !Array.isArray(sanitizedFields)
      ? sanitizedFields as Record<string, unknown>
      : {}),
    // Keep core metadata last so plugin-provided fields cannot forge it.
    event,
    pluginId: envelope.pluginId,
    taskId: envelope.taskId,
    taskKey: envelope.taskKey,
    jobId: envelope.jobId,
    attempt,
  }));
}

function decodeEnvelope(body: unknown): TaskEnvelope {
  if (typeof body === 'string') {
    try {
      return parseTaskEnvelope(JSON.parse(body) as unknown);
    } catch (error) {
      if (error instanceof SyntaxError) throw new TypeError('Task message body is not valid JSON');
      throw error;
    }
  }
  return parseTaskEnvelope(body);
}

function handlerFor(task: RegisteredTask): TaskHandler<unknown> {
  return task.handler as TaskHandler<unknown>;
}

async function invokeWithTimeout(
  task: RegisteredTask,
  runtime: TaskDispatchRuntime,
  envelope: TaskEnvelope,
  attempt: number,
): Promise<TaskResult> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const context: TaskExecutionContext = {
    db: runtime.db,
    options: runtime.options,
    pluginId: envelope.pluginId,
    taskId: envelope.taskId,
    taskKey: envelope.taskKey,
    kind: envelope.kind,
    source: envelope.source,
    jobId: envelope.jobId,
    idempotencyKey: envelope.idempotencyKey,
    attempt,
    scheduledAt: envelope.scheduledAt,
    localSlot: envelope.localSlot,
    signal: controller.signal,
    log: (message, fields = {}) => {
      structuredTaskLog('task.plugin_log', envelope, attempt, {
        message: safeText(message),
        fields,
      });
    },
  };

  const handlerPromise = Promise.resolve().then(() => (
    handlerFor(task)(context, envelope.payload)
  ));
  // The message can be retried as soon as the timeout fires, but the task
  // slot must remain occupied until the underlying handler settles. This
  // prevents a late handler from overlapping the same task's retry.
  const handlerCompletion = handlerPromise.then(
    () => undefined,
    () => undefined,
  );
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new TaskTimeoutError(handlerCompletion));
    }, task.timeoutSeconds * 1000);
  });

  try {
    return await Promise.race([handlerPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

function isTaskResult(value: unknown): value is TaskResult {
  return value !== null
    && typeof value === 'object'
    && 'status' in value
    && ((value as { status?: unknown }).status === 'success'
      || (value as { status?: unknown }).status === 'retry'
      || (value as { status?: unknown }).status === 'discard');
}

async function executeMessage(
  message: TaskMessageLike,
  envelope: TaskEnvelope,
  task: RegisteredTask,
  runtime: TaskDispatchRuntime,
  holdTaskSlot: (completion: Promise<unknown>) => void,
): Promise<void> {
  const finalizer = createMessageFinalizer(message);
  const attempt = attemptNumber(message);
  try {
    const result = await invokeWithTimeout(task, runtime, envelope, attempt);
    if (!isTaskResult(result)) {
      structuredTaskLog('task.invalid_result', envelope, attempt);
      await finalizer.retry(retryDelay(attempt));
      return;
    }
    if (result.status === 'success' || result.status === 'discard') {
      await finalizer.ack();
      return;
    }
    await finalizer.retry(retryDelay(attempt, result.delaySeconds));
  } catch (error) {
    if (error instanceof TaskTimeoutError) {
      holdTaskSlot(error.handlerCompletion);
    }
    structuredTaskLog(
      error instanceof TaskTimeoutError ? 'task.timeout' : 'task.handler_error',
      envelope,
      attempt,
      { errorType: error instanceof Error ? error.name : typeof error },
    );
    await finalizer.retry(retryDelay(attempt));
  }
}

interface PendingExecution {
  taskIdentity: string;
  taskConcurrency: number;
  run: (holdTaskSlot: (completion: Promise<unknown>) => void) => Promise<void>;
  retryIfLateHandlerOccupiesSlot: () => Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

/** Fair scheduler shared by Queue events within one Worker isolate. */
class InFlightScheduler {
  private running = 0;
  private lateHandlers = 0;
  private readonly runningByTask = new Map<string, number>();
  private readonly lateHandlersByTask = new Map<string, number>();
  private readonly pending: PendingExecution[] = [];

  run(
    taskIdentity: string,
    taskConcurrency: number,
    run: PendingExecution['run'],
    retryIfLateHandlerOccupiesSlot: PendingExecution['retryIfLateHandlerOccupiesSlot'],
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      this.pending.push({
        taskIdentity,
        taskConcurrency,
        run,
        retryIfLateHandlerOccupiesSlot,
        resolve,
        reject,
      });
      this.pump();
    });
  }

  private releaseTask(taskIdentity: string): void {
    const current = (this.runningByTask.get(taskIdentity) ?? 1) - 1;
    if (current <= 0) this.runningByTask.delete(taskIdentity);
    else this.runningByTask.set(taskIdentity, current);
  }

  private pump(): void {
    // A timed-out handler cannot be forcefully stopped. If late handlers alone
    // saturate this task's configured capacity or the isolate's global cap,
    // retry queued deliveries immediately instead of waiting forever. When
    // healthy handlers are still running, wait for them to release slots.
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const item = this.pending[index];
      if (
        (this.lateHandlersByTask.get(item.taskIdentity) ?? 0) >= item.taskConcurrency
        || this.lateHandlers >= TASK_GLOBAL_MAX_IN_FLIGHT
      ) {
        this.pending.splice(index, 1);
        void Promise.resolve()
          .then(item.retryIfLateHandlerOccupiesSlot)
          .then(item.resolve, item.reject);
      }
    }

    while (this.running + this.lateHandlers < TASK_GLOBAL_MAX_IN_FLIGHT) {
      const nextIndex = this.pending.findIndex(item => (
        (this.runningByTask.get(item.taskIdentity) ?? 0) < item.taskConcurrency
      ));
      if (nextIndex === -1) return;
      const [next] = this.pending.splice(nextIndex, 1);
      this.running += 1;
      this.runningByTask.set(
        next.taskIdentity,
        (this.runningByTask.get(next.taskIdentity) ?? 0) + 1,
      );
      let taskSlotCompletion: Promise<void> | undefined;
      const holdTaskSlot = (completion: Promise<unknown>): void => {
        if (taskSlotCompletion !== undefined) return;
        // JavaScript cannot terminate a handler that ignores AbortSignal. Keep
        // its task slot until it really settles; later messages that cannot
        // fit retry immediately, while unrelated tasks still use the isolate.
        this.lateHandlersByTask.set(
          next.taskIdentity,
          (this.lateHandlersByTask.get(next.taskIdentity) ?? 0) + 1,
        );
        this.lateHandlers += 1;
        taskSlotCompletion = Promise.resolve(completion).then(
          () => undefined,
          () => undefined,
        ).then(() => {
          this.lateHandlers -= 1;
          const count = (this.lateHandlersByTask.get(next.taskIdentity) ?? 1) - 1;
          if (count <= 0) this.lateHandlersByTask.delete(next.taskIdentity);
          else this.lateHandlersByTask.set(next.taskIdentity, count);
        });
      };
      void Promise.resolve()
        .then(() => next.run(holdTaskSlot))
        .then(
          () => next.resolve(),
          error => next.reject(error),
        )
        .finally(() => {
          this.running -= 1;
          // A late handler keeps only its task identity occupied. Other task
          // identities can use the global dispatcher capacity immediately.
          this.pump();
          const releaseTaskSlot = (): void => {
            this.releaseTask(next.taskIdentity);
            this.pump();
          };
          if (taskSlotCompletion !== undefined) {
            void taskSlotCompletion.then(releaseTaskSlot, releaseTaskSlot);
          } else {
            releaseTaskSlot();
          }
        });
    }
  }
}

// Queue events can overlap in one Worker isolate, so task limits and late
// handler reservations must outlive a single delivered batch.
const isolateScheduler = new InFlightScheduler();

function hasFailedDependency(
  pluginId: string,
  diagnostics: TaskDispatchRuntime['activationDiagnostics'],
  initFailures: TaskDispatchRuntime['initFailures'],
): boolean {
  const visited = new Set<string>([pluginId]);
  const queue: string[] = [pluginId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const issue of diagnostics) {
      if (issue.pluginId !== current || !issue.dependencyId) continue;
      if (Object.prototype.hasOwnProperty.call(initFailures, issue.dependencyId)) {
        return true;
      }
      if (!visited.has(issue.dependencyId)) {
        visited.add(issue.dependencyId);
        queue.push(issue.dependencyId);
      }
    }
  }
  return false;
}

async function processMessage(
  message: TaskMessageLike,
  runtime: TaskDispatchRuntime,
  scheduler: InFlightScheduler,
): Promise<void> {
  let envelope: TaskEnvelope;
  try {
    envelope = decodeEnvelope(message.body);
  } catch {
    // A malformed envelope can never become valid through Queue retries.
    await createMessageFinalizer(message).ack();
    return;
  }

  const attempt = attemptNumber(message);
  const finalizer = createMessageFinalizer(message);
  // Check initialization failures before the activation set: a plugin whose
  // init failed is removed from `activatedPlugins` for the request, but its
  // queued messages should be retried so a transient init failure can recover
  // within Queue's retry budget. Genuinely disabled plugins are not reported
  // in `initFailures` and are still acknowledged below.
  if (Object.prototype.hasOwnProperty.call(runtime.initFailures, envelope.pluginId)) {
    structuredTaskLog('task.retry_plugin_init_failure', envelope, attempt);
    await finalizer.retry(retryDelay(attempt));
    return;
  }

  if (envelope.pluginId !== CORE_TASK_OWNER_ID && !runtime.activatedPlugins.has(envelope.pluginId)) {
    // A consumer whose required provider failed init (directly or transitively)
    // is removed from the active set too, but that is transient — retry so the
    // task survives the provider's retry budget instead of being silently acked.
    const blockedByFailedDependency = hasFailedDependency(
      envelope.pluginId,
      runtime.activationDiagnostics,
      runtime.initFailures,
    );
    if (blockedByFailedDependency) {
      structuredTaskLog('task.retry_dependency_init_failure', envelope, attempt);
      await finalizer.retry(retryDelay(attempt));
      return;
    }
    structuredTaskLog('task.discard_inactive_plugin', envelope, attempt);
    await finalizer.ack();
    return;
  }

  const task = findTask(envelope.pluginId, envelope.taskId, envelope.kind);
  if (!task) {
    structuredTaskLog('task.discard_unknown_task', envelope, attempt);
    await finalizer.ack();
    return;
  }

  return scheduler.run(
    taskIdentity(task.pluginId, task.id),
    task.concurrency,
    holdTaskSlot => executeMessage(message, envelope, task, runtime, holdTaskSlot),
    () => finalizer.retry(retryDelay(attempt)),
  );
}

/** Dispatch a complete Queue batch with bounded task-level concurrency. */
export async function dispatchTaskMessages(
  messages: readonly TaskMessageLike[],
  runtime: TaskDispatchRuntime,
): Promise<void> {
  if (messages.length === 0) return;
  await settleMessages(messages.map(message => processMessage(message, runtime, isolateScheduler)));
}

/** Let the provider apply its configured retry budget when dispatch is unavailable. */
export async function retryTaskMessages(messages: readonly TaskMessageLike[]): Promise<void> {
  await settleMessages(messages.map(message => (
    createMessageFinalizer(message).retry(retryDelay(attemptNumber(message)))
  )));
}

async function settleMessages(pending: readonly Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(pending);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}
