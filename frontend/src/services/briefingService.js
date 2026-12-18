import { normalizeBriefing } from '../briefing.js';

export async function requestEnrichedBriefing(token, signal) {
  if (typeof token !== 'string' || !token.trim()) return null;

  let response;
  try {
    response = await fetch('/api/briefing', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal,
      body: JSON.stringify({ token: token.trim() }),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return null;
  }

  if (!response.ok) return null;
  const body = await response.json().catch(() => null);
  return normalizeBriefing(body);
}
