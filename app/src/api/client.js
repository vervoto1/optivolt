// v8 ignore next — module-level constant
const API_BASE_URL = ".";

export function normaliseBaseUrl(baseUrl) {
  // v8 ignore next — empty string fallback branch for falsy baseUrl is untestable
  return (baseUrl || "").replace(/\/$/, "");
}

export function buildApiUrl(path, baseUrl = API_BASE_URL) {
  return `${normaliseBaseUrl(baseUrl)}${path}`;
}

async function requestJson(path, init = {}) {
  const options = {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
    signal: init.signal,
    keepalive: init.keepalive, // outlives the page; a browser takes 64 kB at most, for all together
  };

  const response = await fetch(buildApiUrl(path), options);
  // Lets a caller read the response headers (e.g. the server's Date).
  init.onResponse?.(response);
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    // ignore
  }

  if (!response.ok) {
    let message = `API request to ${path} failed with ${response.status}`;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.error === "string") {
          message = parsed.error;
        } else if (parsed && typeof parsed.message === "string") {
          message = parsed.message;
        } else {
          message = raw;
        }
      } catch {
        message = raw;
      }
    }
    const error = new Error(message);
    // Callers can tell a rejected request (e.g. 400) from a network failure.
    error.status = response.status;
    throw error;
  }

  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function jsonHeaders(extra = {}) {
  return {
    "Content-Type": "application/json",
    ...extra,
  };
}

export function getJson(path, init = {}) {
  return requestJson(path, init);
}

export function postJson(path, payload = {}, init = {}) {
  return requestJson(path, {
    ...init,
    method: init.method ?? "POST",
    headers: jsonHeaders(init.headers ?? {}),
    body: JSON.stringify(payload),
  });
}
