import { useState } from "preact/hooks";
import { ApiError, errorText } from "./api";
import { goLogin } from "./passkey";

/** 管理画面の操作：実行中の表示とエラーの表示をまとめる */
export function useAsync() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError("");
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === "login_required") goLogin();
      setError(errorText(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }
  return { error, setError, busy, run };
}
