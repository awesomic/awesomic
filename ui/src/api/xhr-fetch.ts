/**
 * `fetch`, over `XMLHttpRequest`, for a request whose upload progress someone shows: `fetch` has no
 * upload progress event. It answers a real `Response` and fails the way `fetch` fails — a
 * `TypeError` when no answer came, the signal's reason when it was aborted — so `request()` reads
 * its status, body, retries and 401s through the one path it already has.
 */
export function xhrFetch(
  url: string,
  init: {
    method?: string;
    headers: Record<string, string>;
    body?: XMLHttpRequestBodyInit;
    credentials?: RequestCredentials;
    signal: AbortSignal;
  },
  onUploadProgress: (loaded: number, total: number) => void,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { signal } = init;
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const xhr = new XMLHttpRequest();
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      xhr.upload.onprogress = null;
      finish();
    };
    const onAbort = () => {
      settle(() => reject(abortReason(signal)));
      xhr.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    xhr.open(init.method ?? "GET", url, true);
    xhr.withCredentials = init.credentials === "include";
    for (const [name, value] of Object.entries(init.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onUploadProgress(event.loaded, event.total);
    };
    xhr.onload = () =>
      settle(() => {
        // A Response cannot carry a body on a null-body status.
        const body = xhr.status === 204 || xhr.status === 205 || xhr.status === 304 ? null : xhr.responseText;
        resolve(new Response(body, { status: xhr.status, statusText: xhr.statusText, headers: parseHeaders(xhr) }));
      });
    xhr.onerror = () => settle(() => reject(new TypeError("Failed to fetch")));
    xhr.ontimeout = () => settle(() => reject(new TypeError("Failed to fetch")));
    xhr.onabort = () => settle(() => reject(abortReason(signal)));
    xhr.send(init.body ?? null);
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function parseHeaders(xhr: XMLHttpRequest): Headers {
  const headers = new Headers();
  for (const line of xhr
    .getAllResponseHeaders()
    .trim()
    .split(/[\r\n]+/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    try {
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    } catch {
      // A header name the Headers class refuses is not one the caller reads.
    }
  }
  return headers;
}
