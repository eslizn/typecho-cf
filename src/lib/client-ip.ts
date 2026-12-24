const MAX_CLIENT_IP_LENGTH = 128;

function clampClientIp(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > MAX_CLIENT_IP_LENGTH ? trimmed.slice(0, MAX_CLIENT_IP_LENGTH) : trimmed;
}

/**
 * Extract the client IP using Cloudflare's trusted header first, then the
 * first non-empty X-Forwarded-For entry.
 */
export function getClientIp(request?: Request): string {
  const cfIp = request?.headers.get('cf-connecting-ip');
  if (cfIp) return clampClientIp(cfIp);

  const xff = request?.headers.get('x-forwarded-for');
  if (!xff) return '';
  for (const raw of xff.split(',')) {
    const ip = clampClientIp(raw);
    if (ip) return ip;
  }
  return '';
}
