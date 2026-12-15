/**
 * Registers the hook that serves HTML views of the NMOS APIs to browsers.
 *
 * Handlers always produce JSON. For GET requests to / and under /x-nmos whose Accept header prefers
 * text/html, an onSend hook swaps the JSON payload for an HTML rendering of it. Every other client
 * receives the JSON untouched.
 *
 * This is a plain function rather than an encapsulated plugin so the hook applies to all routes.
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { prefersHtml } from "./negotiate.js";
import { contentSecurityPolicy } from "./layout.js";
import { renderHtmlPage } from "./pages.js";

export function registerHtmlViews(
  app: FastifyInstance,
  opts: { supportedApiVersions: string[] },
): void {
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.method !== "GET") return payload;
    const url = req.raw.url ?? "";
    const qi = url.indexOf("?");
    const path = qi < 0 ? url : url.slice(0, qi);
    if (path !== "/" && path !== "/x-nmos" && !path.startsWith("/x-nmos/")) {
      return payload;
    }

    // The representation depends on Accept, so caches must key on it.
    const vary = reply.getHeader("vary");
    const varyStr = Array.isArray(vary) ? vary.join(", ") : String(vary ?? "");
    if (!/\baccept\b/i.test(varyStr)) {
      reply.header("Vary", varyStr ? `${varyStr}, Accept` : "Accept");
    }

    if (!prefersHtml(req.headers.accept)) return payload;
    const ct = reply.getHeader("content-type");
    if (
      typeof ct !== "string" ||
      !/^application\/(.+\+)?json/i.test(ct.trim())
    ) {
      return payload;
    }
    if (typeof payload !== "string") return payload;

    let body: unknown;
    try {
      body = JSON.parse(payload);
    } catch {
      return payload;
    }
    const nonce = randomBytes(16).toString("base64");
    const headers: Record<string, string | undefined> = {};
    for (const h of [
      "link",
      "x-paging-since",
      "x-paging-until",
      "x-paging-limit",
      "x-ancestry-generations",
    ]) {
      const v = reply.getHeader(h);
      headers[h] = Array.isArray(v)
        ? v.join(", ")
        : v === undefined
          ? undefined
          : String(v);
    }
    const html = renderHtmlPage({
      path,
      query: req.query as Record<string, string | string[] | undefined>,
      statusCode: reply.statusCode,
      headers,
      body,
      nonce,
      supportedApiVersions: opts.supportedApiVersions,
    });
    reply.header("Content-Type", "text/html; charset=utf-8");
    reply.header("Content-Security-Policy", contentSecurityPolicy(nonce));
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.removeHeader("content-length");
    return html;
  });
}
