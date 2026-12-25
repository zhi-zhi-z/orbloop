// WeChat HTTP entry coverage + security boundary:
//  - /health and unknown routes
//  - WeChat URL verification (valid signature round-trip; bad signature 403)
//  - encrypted text callback -> shared runtime dependency -> encrypted passive reply
//  - event callback does not call the query dependency
// The bot must be reachable via `npm run wechat` (wechat-bot.ts); the CLI inline
// server was removed so external messages never reach the writable queryLoop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";

const AES_KEY_STR = Buffer.alloc(32, 7).toString("base64").replace(/=+$/, "");
process.env["WECHAT_TOKEN"] = "wechat-test-token";
process.env["WECHAT_ENCODING_AES_KEY"] = AES_KEY_STR;
process.env["WECHAT_CORP_ID"] = "corp-test";
process.env["WECHAT_AGENT_ID"] = "1000002";

const { createWechatServer } = await import("../src/wechat/server.js");

const TOKEN = process.env["WECHAT_TOKEN"]!;
const AES_KEY = Buffer.from(AES_KEY_STR + "=", "base64");

function encryptWechat(text: string): string {
  const msgLen = Buffer.alloc(4);
  msgLen.writeUInt32BE(Buffer.byteLength(text, "utf8"), 0);
  const raw = Buffer.concat([randomBytes(16), msgLen, Buffer.from(text, "utf8"), Buffer.from("corp-test", "utf8")]);
  const padLen = 32 - (raw.length % 32);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv("aes-256-cbc", AES_KEY, AES_KEY.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

function decryptWechat(encoded: string): string {
  const decipher = createDecipheriv("aes-256-cbc", AES_KEY, AES_KEY.subarray(0, 16));
  decipher.setAutoPadding(false);
  let decrypted = Buffer.concat([decipher.update(encoded, "base64"), decipher.final()]);
  const padLen = decrypted[decrypted.length - 1];
  decrypted = decrypted.subarray(0, decrypted.length - padLen);
  const msgLen = decrypted.readUInt32BE(16);
  return decrypted.subarray(20, 20 + msgLen).toString("utf8");
}

function signature(timestamp: string, nonce: string, encrypted: string): string {
  return createHash("sha1").update([TOKEN, timestamp, nonce, encrypted].sort().join("")).digest("hex");
}

const nowSec = (): string => String(Math.floor(Date.now() / 1000));

async function withServer<T>(
  deps: { enqueueQuery: (input: string, msgType: string) => Promise<{ text: string; files: string[] }> },
  fn: (port: number, server: Server) => Promise<T>,
): Promise<T> {
  let server: Server | undefined;
  const port = await new Promise<number>((resolve, reject) => {
    server = createWechatServer(deps, 0, (p) => resolve(p));
    server.once("error", reject);
  });
  try { return await fn(port, server!); }
  finally {
    server!.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
}

test("WeChat server: health, unknown route and bad signature", async () => {
  await withServer({ enqueueQuery: async () => ({ text: "unused", files: [] }) }, async (port, server) => {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "OK");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object" && addr.address === "127.0.0.1", "WeChat must bind loopback by default");
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.equal(missing.status, 404);
    const bad = await fetch(`http://127.0.0.1:${port}/wechat?msg_signature=bad&timestamp=1&nonce=2&echostr=abc`);
    assert.equal(bad.status, 403);
    assert.equal(await bad.text(), "Forbidden");
  });
});

test("WeChat server: valid URL verification decrypts and returns echostr", async () => {
  await withServer({ enqueueQuery: async () => ({ text: "unused", files: [] }) }, async (port) => {
    const echostr = "echo-verify-123";
    const encrypted = encryptWechat(echostr);
    const timestamp = nowSec();
    const nonce = "nonce-1";
    const sig = signature(timestamp, nonce, encrypted);
    const res = await fetch(`http://127.0.0.1:${port}/wechat?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(encrypted)}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), echostr);
  });
});

test("WeChat server: encrypted text callback reaches the injected query and returns an encrypted passive reply", async () => {
  const seen: Array<{ input: string; msgType: string }> = [];
  await withServer({
    enqueueQuery: async (input, msgType) => { seen.push({ input, msgType }); return { text: "pong from shared runtime", files: [] }; },
  }, async (port) => {
    const timestamp = nowSec();
    const nonce = "nonce-2";
    const plain = `<xml><ToUserName><![CDATA[corp-test]]></ToUserName><FromUserName><![CDATA[user-1]]></FromUserName><CreateTime>${timestamp}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hello wechat]]></Content><MsgId>123456</MsgId><AgentID>1000002</AgentID></xml>`;
    const encrypted = encryptWechat(plain);
    const sig = signature(timestamp, nonce, encrypted);
    const res = await fetch(`http://127.0.0.1:${port}/wechat?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`, {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: `<xml><ToUserName><![CDATA[corp-test]]></ToUserName><AgentID><![CDATA[1000002]]></AgentID><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
    });
    assert.equal(res.status, 200);
    const replyXml = await res.text();
    const enc = replyXml.match(/<Encrypt><!\[CDATA\[(.*?)\]\]><\/Encrypt>/)?.[1];
    assert.ok(enc, "reply must be encrypted");
    const decrypted = decryptWechat(enc!);
    assert.match(decrypted, /pong from shared runtime/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].msgType, "text");
    assert.match(seen[0].input, /hello wechat/);
    assert.match(seen[0].input, /UNTRUSTED/i, "external message must be marked untrusted");
  });
});

test("WeChat server: POST rejects bad/missing signatures and stale timestamps without querying", async () => {
  let calls = 0;
  await withServer({ enqueueQuery: async () => { calls++; return { text: "should not run", files: [] }; } }, async (port) => {
    const timestamp = nowSec();
    const nonce = "nonce-bad";
    const plain = `<xml><ToUserName><![CDATA[corp-test]]></ToUserName><FromUserName><![CDATA[user-1]]></FromUserName><CreateTime>${timestamp}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[attack]]></Content><MsgId>987</MsgId><AgentID>1000002</AgentID></xml>`;
    const encrypted = encryptWechat(plain);
    const body = `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`;
    const post = (query: string) => fetch(`http://127.0.0.1:${port}/wechat?${query}`, {
      method: "POST", headers: { "content-type": "application/xml" }, body,
    });
    const bad = await post(`msg_signature=deadbeef&timestamp=${timestamp}&nonce=${nonce}`);
    assert.equal(bad.status, 403);
    const missing = await post(`timestamp=${timestamp}&nonce=${nonce}`);
    assert.equal(missing.status, 403);
    const oldTs = String(Number(timestamp) - 3600);
    const oldSig = signature(oldTs, nonce, encrypted);
    const stale = await post(`msg_signature=${oldSig}&timestamp=${oldTs}&nonce=${nonce}`);
    assert.equal(stale.status, 403);
    assert.equal(calls, 0, "unauthenticated/stale callbacks must not reach the query");
  });
});

test("WeChat server: replayed signed callback is ignored after the first processing", async () => {
  const seen: string[] = [];
  await withServer({
    enqueueQuery: async (input) => { seen.push(input); return { text: "pong", files: [] }; },
  }, async (port) => {
    const timestamp = nowSec();
    const nonce = "nonce-replay";
    const plain = `<xml><ToUserName><![CDATA[corp-test]]></ToUserName><FromUserName><![CDATA[user-1]]></FromUserName><CreateTime>${timestamp}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[only once]]></Content><MsgId>555</MsgId><AgentID>1000002</AgentID></xml>`;
    const encrypted = encryptWechat(plain);
    const sig = signature(timestamp, nonce, encrypted);
    const url = `http://127.0.0.1:${port}/wechat?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`;
    const body = `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`;
    const first = await fetch(url, { method: "POST", headers: { "content-type": "application/xml" }, body });
    assert.equal(first.status, 200);
    assert.match(await first.text(), /<Encrypt>/);
    const second = await fetch(url, { method: "POST", headers: { "content-type": "application/xml" }, body });
    assert.equal(second.status, 200);
    assert.equal(await second.text(), "success");
    assert.equal(seen.length, 1, "replayed ciphertext must not enqueue a second query");
  });
});

test("WeChat server: enter_agent event replies without invoking the query dependency", async () => {
  let calls = 0;
  await withServer({ enqueueQuery: async () => { calls++; return { text: "should not run", files: [] }; } }, async (port) => {
    const timestamp = nowSec();
    const nonce = "nonce-3";
    const plain = `<xml><ToUserName><![CDATA[corp-test]]></ToUserName><FromUserName><![CDATA[user-1]]></FromUserName><CreateTime>${timestamp}</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[enter_agent]]></Event><AgentID>1000002</AgentID></xml>`;
    const encrypted = encryptWechat(plain);
    const sig = signature(timestamp, nonce, encrypted);
    const res = await fetch(`http://127.0.0.1:${port}/wechat?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`, {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
    });
    assert.equal(res.status, 200);
    const enc = (await res.text()).match(/<Encrypt><!\[CDATA\[(.*?)\]\]><\/Encrypt>/)?.[1];
    assert.ok(enc);
    assert.match(decryptWechat(enc!), /Orbloop/);
    assert.equal(calls, 0, "event must not enqueue a query");
  });
});
