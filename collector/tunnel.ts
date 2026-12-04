// Gives the webhook listener a public URL (a Cloudflare quick tunnel) and points gaia's GitHub webhook at it.
// The quick tunnel's URL changes each start, so the webhook is created or updated every time.
import { spawn } from "node:child_process";
import { REPO } from "./assemble.ts";
import { ensureWebhook } from "./github.ts";

const PORT = Number(process.env.INFLIGHT_WEBHOOK_PORT ?? 5198);
const SECRET = process.env.INFLIGHT_WEBHOOK_SECRET;
const CLOUDFLARED = process.env.CLOUDFLARED ?? "cloudflared";
const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

if (!SECRET) throw new Error("INFLIGHT_WEBHOOK_SECRET is not set");
const WEBHOOK_SECRET: string = SECRET;
const child = spawn(CLOUDFLARED, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${PORT}`], { stdio: ["ignore", "inherit", "pipe"] });
let pointed = false;
/** A failed point leaves the webhook on a tunnel that just died; retry, then hand the whole unit to systemd. */
async function point(url: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const id = await ensureWebhook(REPO, `${url}/api/github`, WEBHOOK_SECRET);
      console.log(`[inflight tunnel] webhook ${id} -> ${url}/api/github`);
      return;
    } catch (e) {
      console.error(`[inflight tunnel] could not point the webhook (attempt ${attempt}/3):`, e);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 5_000));
    }
  }
  child.kill();
}
child.stderr.on("data", (chunk: Buffer) => {
  const text = chunk.toString();
  process.stderr.write(text);
  const url = TUNNEL_URL.exec(text)?.[0];
  if (!url || pointed) return;
  pointed = true;
  void point(url);
});
child.on("exit", (code) => process.exit(code ?? 1));
