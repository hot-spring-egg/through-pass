import { startAuthentication } from "@simplewebauthn/browser";
import { api, ApiError } from "./api";

/** もう一度本人確認（指紋・顔認証）を行う */
export async function reauth(): Promise<void> {
  const { options, challengeId } = await api<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"]; challengeId: string }>(
    "/api/staff/reauth/options",
    { body: {} },
  );
  const response = await startAuthentication({ optionsJSON: options });
  await api("/api/staff/reauth/verify", { body: { challengeId, response } });
}

/** 重要な操作。本人確認が必要と言われたら、確認してからやり直す */
export async function critical<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError && e.code === "reauth_required") {
      await reauth();
      return await fn();
    }
    throw e;
  }
}

export function goLogin() {
  location.href = `/staff?next=${encodeURIComponent(location.pathname)}`;
}
