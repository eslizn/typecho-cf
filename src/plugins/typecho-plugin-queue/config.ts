import { cloudflareTaskQueueName, DEFAULT_TASK_QUEUE_NAME } from './binding';

/** Plugin-owned Queue settings; no Worker environment fallbacks. */
export interface QueueProviderConfig {
  /** Name shown on the admin Queue page and used for drift warnings. */
  queueName: string;
  /** Optional Cloudflare account id for the read-only account API. */
  accountId: string;
  /** Optional read-only (Queues Read) API token. */
  apiToken: string;
}

export class QueueConfigValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'QueueConfigValidationError';
    this.code = code;
  }
}

const MAX_QUEUE_NAME_LENGTH = 255;
const MAX_ACCOUNT_ID_LENGTH = 64;
const MAX_API_TOKEN_LENGTH = 512;

function boundedString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : '';
}

/** Normalize plugin configuration saved in `typecho_options` (`plugin:<id>`). */
export function readQueueProviderConfig(value: unknown): QueueProviderConfig {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    queueName: cloudflareTaskQueueName(record.queueName),
    accountId: boundedString(record.accountId, MAX_ACCOUNT_ID_LENGTH),
    apiToken: boundedString(record.apiToken, MAX_API_TOKEN_LENGTH),
  };
}

/** Strict validation run during plugin:config:beforeSave. */
export function validateQueueProviderConfig(value: unknown): QueueProviderConfig {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

  if (record.queueName !== undefined && record.queueName !== null && typeof record.queueName !== 'string') {
    throw new QueueConfigValidationError(
      'invalidQueueName',
      'Queue name must be 1-255 characters without whitespace or control characters.',
    );
  }
  const rawQueueName = typeof record.queueName === 'string' ? record.queueName.trim() : '';
  if (rawQueueName.length > 0) {
    if (rawQueueName.length > MAX_QUEUE_NAME_LENGTH || /[\s\p{Cc}]/u.test(rawQueueName)) {
      throw new QueueConfigValidationError(
        'invalidQueueName',
        'Queue name must be 1-255 characters without whitespace or control characters.',
      );
    }
  }
  const queueName = rawQueueName || DEFAULT_TASK_QUEUE_NAME;

  const rawAccountId = typeof record.accountId === 'string' ? record.accountId.trim() : '';
  if (rawAccountId.length > 0 && !/^[A-Za-z0-9_-]{1,64}$/.test(rawAccountId)) {
    throw new QueueConfigValidationError(
      'invalidAccountId',
      'Cloudflare account ID must be 1-64 characters using letters, digits, underscore, or hyphen.',
    );
  }

  const rawApiToken = typeof record.apiToken === 'string' ? record.apiToken.trim() : '';
  if (rawApiToken.length > 0) {
    if (rawApiToken.length > MAX_API_TOKEN_LENGTH || /[\s\p{Cc}]/u.test(rawApiToken)) {
      throw new QueueConfigValidationError(
        'invalidApiToken',
        'Cloudflare API token must be at most 512 characters without whitespace or control characters.',
      );
    }
  }

  if ((rawAccountId.length > 0) !== (rawApiToken.length > 0)) {
    throw new QueueConfigValidationError(
      'incompleteApiCredentials',
      'Provide both Cloudflare account ID and API token together, or leave both empty.',
    );
  }

  return {
    queueName,
    accountId: rawAccountId,
    apiToken: rawApiToken,
  };
}
