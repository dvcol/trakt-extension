type TraktCallback = { code: string; state: string };

type LoginResponse = { type: 'simkl'; code: string } | { type: 'trakt'; callback: TraktCallback } | { type: 'denied'; state: string };

/** A cancelled attempt can release its own verifier but must never trigger an exchange. */
function loginResponse(query?: Record<string, string>): LoginResponse | undefined {
  if (!query) return;
  if (query.error) {
    if (query.state && !query.simkl) return { type: 'denied', state: query.state };
    return;
  }
  if (!query.code) return;
  if (query.simkl === 'true' || query.simkl === '1') return { type: 'simkl', code: query.code };
  if (query.state && !query.simkl) return { type: 'trakt', callback: { code: query.code, state: query.state } };
}

export { loginResponse };
export type { TraktCallback, LoginResponse };
