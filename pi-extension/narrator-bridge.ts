/**
 * narrator-bridge — stream pi's live thinking (e.g. DeepSeek chain-of-thought)
 * into NarratorIDE for persona-voiced narration.
 *
 * pi emits `message_update` events while the model streams. This extension maps
 * those token deltas into NarratorIDE's chunk vocabulary
 * (`thinking` / `action` / `content` / `done`) and pushes them to NarratorIDE
 * over WebSocket (or HTTP as a fallback).
 *
 * Config (env vars, all optional):
 *   NARRATOR_BRIDGE_URL          ws://localhost:3000          NarratorIDE WebSocket
 *   NARRATOR_BRIDGE_API_KEY      (empty)                     APP_API_KEY, if set on the server
 *   NARRATOR_BRIDGE_PERSONA      (auto-detect)               persona override, e.g. "rust"
 *   NARRATOR_BRIDGE_TONE         casual                      tone override
 *   NARRATOR_BRIDGE_ENABLE_AUDIO false                       TTS on narration
 *   NARRATOR_BRIDGE_ENABLED      true                        master switch
 *
 * Commands:
 *   /narrator [on|off]           toggle / status of the bridge
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createServer } from "node:http";

// ─── Config ────────────────────────────────────────────────────────────

const BASE_URL = process.env.NARRATOR_BRIDGE_URL || "ws://localhost:3000";
const API_KEY = process.env.NARRATOR_BRIDGE_API_KEY || "";
const PERSONA = process.env.NARRATOR_BRIDGE_PERSONA || undefined;
const TONE = process.env.NARRATOR_BRIDGE_TONE || "casual";
const ENABLE_AUDIO = process.env.NARRATOR_BRIDGE_ENABLE_AUDIO === "true";

const EXT_TO_LANGUAGE: Record<string, string> = {
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".ts": "typescript", ".tsx": "typescript",
  ".rs": "rust",
  ".go": "go",
  ".py": "python",
  ".c": "c", ".h": "c",
  ".java": "java",
  ".lisp": "lisp", ".clj": "lisp", ".cljs": "lisp", ".el": "lisp", ".scm": "lisp",
  ".rb": "ruby", ".swift": "swift", ".php": "php",
  ".sh": "javascript", ".bash": "javascript", ".zsh": "javascript",
  ".css": "javascript", ".html": "javascript", ".json": "javascript",
  ".md": "typescript", ".yml": "typescript", ".yaml": "typescript",
};

function detectLanguage(filename?: string): string | undefined {
  if (!filename) return undefined;
  const dot = String(filename).lastIndexOf(".");
  if (dot < 0) return undefined;
  return EXT_TO_LANGUAGE[String(filename).slice(dot).toLowerCase()];
}

function wsUrl(): string {
  const sep = BASE_URL.includes("?") ? "&" : "?";
  return API_KEY ? `${BASE_URL}${sep}api_key=${encodeURIComponent(API_KEY)}` : BASE_URL;
}

function httpUrl(): string {
  return BASE_URL.replace(/^ws/, "http") + "/api/pi/ingest";
}

export default function (pi: ExtensionAPI) {
  let enabled = process.env.NARRATOR_BRIDGE_ENABLED !== "false";

  const WebSocketCtor: any = (globalThis as any).WebSocket;
  let ws: any = null;
  let reconnectTimer: any = null;
  let lastLanguage: string | undefined;
  let lastPrompt: string | undefined;
  let sessionOpen = false;
  let lastCtx: ExtensionContext | undefined;

  // ─── Transport ──────────────────────────────────────────────────────

  function send(msg: Record<string, unknown>) {
    if (!enabled) return;
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(msg));
        return;
      } catch {
        // fall through to HTTP
      }
    }
    if (typeof fetch === "function") {
      // HTTP fallback (fire-and-forget)
      fetch(httpUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg),
      }).catch(() => {});
    }
  }

  function connect() {
    if (!enabled || !WebSocketCtor) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return; // connecting/open

    try {
      ws = new WebSocketCtor(wsUrl());
    } catch {
      ws = null;
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      lastCtx?.ui?.setStatus?.("narrator", "🎙️ NarratorIDE connected");
    };
    ws.onerror = () => {
      lastCtx?.ui?.setStatus?.("narrator", "🎙️ NarratorIDE unreachable");
    };
    ws.onclose = () => {
      if (enabled) scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, 5000);
  }

  // ─── PI event → NarratorIDE chunk mapping ────────────────────────────

  function mapEvent(e: any): { type: string; content?: any } | null {
    switch (e && e.type) {
      case "thinking_delta":
        return { type: "thinking", content: e.delta };
      case "text_delta":
        return { type: "content", content: e.delta };
      case "toolcall_end":
        return { type: "action", content: e.toolCall || { name: "", arguments: {} } };
      case "done":
      case "error":
        return { type: "done" };
      default:
        return null;
    }
  }

  function endSession() {
    if (!sessionOpen) return;
    send({ type: "pi-event", chunk: { type: "done" } });
    send({ type: "pi-session-end" });
    sessionOpen = false;
    lastCtx?.ui?.setStatus?.("narrator", "🎙️ NarratorIDE idle");
  }

  // ─── Lifecycle hooks ─────────────────────────────────────────────────

  pi.on("before_agent_start", async (event) => {
    lastPrompt = (event as any).prompt;
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!enabled) return;
    lastCtx = ctx;
    sessionOpen = true;
    connect();
    send({
      type: "pi-session-start",
      meta: {
        prompt: lastPrompt,
        model: process.env.PI_MODEL,
        persona: PERSONA,
        tone: TONE,
        enableAudio: ENABLE_AUDIO,
        language: lastLanguage,
      },
    });
    ctx.ui.setStatus("narrator", "🎙️ NarratorIDE narrating…");
  });

  pi.on("message_update", async (event) => {
    if (!enabled || !sessionOpen) return;
    const e = (event as any).assistantMessageEvent;
    if (!e) return;

    // Detect the file language from the tool call arguments so the persona
    // switches as early as possible (tool_call fires after toolcall_end).
    if (e.type === "toolcall_end") {
      const args = (e.toolCall && e.toolCall.arguments) || {};
      const file = args.filePath || args.path || args.filename;
      if (file) {
        const lang = detectLanguage(String(file));
        if (lang) lastLanguage = lang;
      }
    }

    const chunk = mapEvent(e);
    if (chunk) send({ type: "pi-event", chunk, language: lastLanguage });
  });

  pi.on("tool_call", async (event) => {
    const input = (event as any).input || {};
    const file = input.filePath || input.path || input.filename;
    if (file) {
      const lang = detectLanguage(String(file));
      if (lang) lastLanguage = lang;
    }
  });

  pi.on("agent_settled", async () => {
    endSession();
  });

  pi.on("session_shutdown", async () => {
    endSession();
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    ws = null;
  });

  // ─── Command ─────────────────────────────────────────────────────────

  pi.registerCommand("narrator", {
    description: "Toggle or inspect the NarratorIDE bridge (on|off|status)",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "on") {
        enabled = true;
        connect();
        ctx.ui.notify("NarratorIDE bridge enabled → " + BASE_URL);
      } else if (arg === "off") {
        enabled = false;
        if (ws) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        }
        ws = null;
        ctx.ui.notify("NarratorIDE bridge disabled");
      } else {
        const state = enabled ? "ON" : "OFF";
        const connected = ws && ws.readyState === 1 ? "connected" : "disconnected";
        ctx.ui.notify(
          `NarratorIDE bridge: ${state} (${connected}) → ${BASE_URL} | persona: ${PERSONA || lastLanguage || "auto"}`
        );
      }
    },
  });

  // ─── Voice input: local HTTP prompt injector ─────────────────────
  // NarratorIDE POSTs a Whisper transcript here; we turn it into a real
  // user message via pi.sendUserMessage() (falls back to followUp when busy).
  const PROMPT_PORT = parseInt(process.env.NARRATOR_BRIDGE_PORT || "8643", 10);
  const TOKEN = process.env.NARRATOR_BRIDGE_TOKEN || "";

  const injectPrompt = (text: string): { ok: boolean; error?: string } => {
    try {
      pi.sendUserMessage(text);
      return { ok: true };
    } catch (err: any) {
      try {
        pi.sendUserMessage(text, { deliverAs: "followUp" });
        return { ok: true };
      } catch (err2: any) {
        return { ok: false, error: String(err2?.message || err2) };
      }
    }
  };

  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/prompt") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (!enabled) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "bridge disabled" }));
      return;
    }

    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed: any;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid json" }));
        return;
      }

      if (TOKEN && parsed.token !== TOKEN) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const text = String(parsed.text || "").trim();
      if (!text) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "empty text" }));
        return;
      }

      const result = injectPrompt(text);
      res.writeHead(result.ok ? 200 : 409, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    });
  });

  server.listen(PROMPT_PORT, "127.0.0.1", () => {
    lastCtx?.ui?.setStatus?.("narrator", `🎙️ voice injector on :${PROMPT_PORT}`);
  });
  server.on("error", () => {
    // Port likely taken — voice injection is optional; the bridge still works.
  });
}
