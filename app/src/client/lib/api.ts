export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public messages: string[] = [],
  ) {
    super(message);
  }
}

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<T> {
  // timeoutMs：電波が弱いときに待ち続けないよう、時間を区切る（受付のオフライン判定に切り替えるため）
  const ctrl = init.timeoutMs ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), init.timeoutMs) : null;
  const res = await fetch(path, {
    signal: ctrl?.signal,
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.headers ?? {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
  });
  const data = await res
    .json()
    .catch(() => ({}))
    .finally(() => timer && clearTimeout(timer));
  if (!res.ok) {
    const d = data as { error?: string; message?: string; messages?: string[] };
    throw new ApiError(res.status, d.error ?? "error", d.message ?? d.messages?.join("\n") ?? "エラーが起きました", d.messages ?? []);
  }
  return data as T;
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.messages.length > 0 ? e.messages.join("\n") : e.message;
  if (e instanceof Error && ["NotAllowedError", "AbortError", "WebAuthnError", "InvalidStateError"].includes(e.name)) {
    return "パスキーの確認が取り消されたか、時間切れになりました。登録したスマホ（またはパソコン）で、もう一度お試しください";
  }
  return "通信できませんでした。電波の状態を確認して、もう一度お試しください";
}
