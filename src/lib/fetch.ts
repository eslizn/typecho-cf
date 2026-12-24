export async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 10_000,
  timeoutMessage = 'Request timed out',
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = init?.signal;
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new Error('Request cancelled before start');
    }
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const { signal: _, ...rest } = init ?? {};
    return await fetch(url, { ...rest, signal: controller.signal });
  } catch (error) {
    const isAbortError = (error instanceof DOMException || error instanceof Error)
      && error.name === 'AbortError';
    if (isAbortError) {
      throw new Error(timeoutMessage);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}
