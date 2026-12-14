// プッシュ通知用の鍵（VAPID）を作る。公開鍵は wrangler.jsonc の VAPID_PUBLIC_KEY に、
// 秘密鍵は `npx wrangler secret put VAPID_PRIVATE_KEY` で設定する（秘密鍵はファイルに保存しない・共有しない）
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const b64url = (b) => Buffer.from(b).toString("base64url");
console.log(`VAPID_PUBLIC_KEY=${b64url(raw)}`);
console.log(`VAPID_PRIVATE_KEY=${jwk.d}`);
