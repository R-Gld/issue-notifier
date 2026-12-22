import { verify } from "@octokit/webhooks-methods";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { log } from "./log.ts";
import type { Notifier, WebhookRepository } from "./notifier.ts";
import type { PrFollowUp } from "./prs.ts";
import type { Store } from "./store.ts";

const MAX_BODY = 5 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * The client's address: the last X-Forwarded-For entry, the one the reverse proxy added. Those
 * before it are whatever the client sent.
 */
const clientIp = (req: IncomingMessage): string | undefined => {
  // Node joins repeated X-Forwarded-For headers into one, comma-separated.
  const forwarded = req.headers["x-forwarded-for"];
  return (typeof forwarded === "string" ? forwarded.split(",").at(-1)!.trim() : "") || req.socket.remoteAddress;
};

const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Serves `/health`, `/webhook` when a secret is set (without one, nothing could be verified), and
 * `/kchat/command` when a slash command token is set: the PR status command.
 */
export function createApp(deps: {
  secret?: string;
  notifier: Notifier;
  store: Store;
  /** One token per kChat command running it: aliases. */
  command?: { tokens: string[]; prs: PrFollowUp };
}): Server {
  return createServer(async (req, res) => {
    const send = (status: number, body: string) => res.writeHead(status, { "Content-Type": "text/plain" }).end(body);
    // Always set on requests an http.Server receives.
    const path = req.url!.split("?")[0];

    if (req.method === "GET" && path === "/health") return send(200, "ok");
    if (req.method === "POST" && path === "/kchat/command" && deps.command) {
      let form: URLSearchParams;
      try {
        form = new URLSearchParams(await readBody(req));
      } catch {
        return send(413, "payload too large");
      }
      const token = form.get("token") ?? "";
      // Every token is compared, so the time taken tells nothing of which one is close.
      if (!deps.command.tokens.map((t) => sameToken(token, t)).includes(true)) {
        log.warn("invalid slash command token", { ip: clientIp(req) });
        return send(401, "invalid token");
      }
      const userId = form.get("user_id");
      const userName = form.get("user_name");
      if (!userId || !userName) return send(400, "missing user");
      const text = form.get("text") ?? "";
      log.info("pull request status asked", { user: userName, text });
      // kChat waits 3 seconds at most: the status, which asks GitHub, follows as a direct message.
      const answer = deps.command.prs.statusCommand(userId, userName, text, form.get("command") || "/desktop-pr-status");
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ response_type: "ephemeral", text: answer }));
    }
    if (req.method !== "POST" || path !== "/webhook" || !deps.secret) return send(404, "not found");

    // Cheap rejection before reading up to 5 MB of an unsigned body.
    if (typeof req.headers["x-hub-signature-256"] !== "string") return send(401, "invalid signature");

    let body: string;
    try {
      body = await readBody(req);
    } catch {
      return send(413, "payload too large");
    }

    const signature = req.headers["x-hub-signature-256"];
    if (typeof signature !== "string" || !(await verify(deps.secret, body, signature).catch(() => false))) {
      log.warn("invalid webhook signature", { ip: clientIp(req) });
      return send(401, "invalid signature");
    }

    const event = String(req.headers["x-github-event"] ?? "");
    const delivery = String(req.headers["x-github-delivery"] ?? "");
    if (event === "ping") {
      log.info("webhook ping received", { delivery });
      return send(200, "pong");
    }

    let payload: { repository?: WebhookRepository };
    try {
      payload = JSON.parse(body);
    } catch {
      return send(400, "invalid json");
    }
    if (!deps.notifier.repoOf(payload.repository)) return send(202, "ignored repository");
    if (delivery && !deps.store.markDelivery(delivery)) return send(200, "duplicate delivery");

    log.info("webhook received", {
      repo: payload.repository?.full_name,
      event,
      action: (payload as { action?: string }).action,
      delivery,
    });
    // GitHub keeps the delivery id on manual redeliveries: forget failed ones so they can be retried.
    void deps.notifier.enqueue(`${event} ${delivery}`, () => deps.notifier.handleEvent(event, payload)).then((ok) => {
      if (!ok && delivery) deps.store.forgetDelivery(delivery);
    });
    return send(202, "accepted");
  });
}
