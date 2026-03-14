import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { spawn, ChildProcess } from "node:child_process";
import { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const PORT = parseInt(process.env.PORT || "3000", 10);

// --- GWS child process management ---

let gwsProcess: ChildProcess | null = null;

function spawnGws(): ChildProcess {
  console.log("[gws] spawning child process...");
  const child = spawn("npx", ["gws", "mcp"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      // gws reads credentials from these env vars
      // GOOGLE_WORKSPACE_CLI_TOKEN: JSON stringified OAuth token
      // GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE: path to OAuth credentials file
    },
    shell: true,
  });

  child.stderr?.on("data", (data: Buffer) => {
    console.error("[gws stderr]", data.toString().trim());
  });

  child.on("exit", (code) => {
    console.error(`[gws] process exited with code ${code}`);
    gwsProcess = null;
  });

  child.on("error", (error) => {
    console.error("[gws] process error:", error);
    gwsProcess = null;
  });

  console.log("[gws] child process spawned with PID:", child.pid);
  return child;
}

function ensureGws(): ChildProcess {
  if (!gwsProcess || gwsProcess.exitCode !== null) {
    gwsProcess = spawnGws();
  }
  return gwsProcess;
}

// --- JSON-RPC message framing over stdio ---

function sendToGws(message: JSONRPCMessage): void {
  const child = ensureGws();
  const data = JSON.stringify(message);
  console.log("[gws] sending message:", data);
  child.stdin?.write(data + "\n");
}

function createGwsMessageStream(): AsyncIterable<JSONRPCMessage> {
  const child = ensureGws();
  let buffer = "";

  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<JSONRPCMessage>> {
          return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
              console.error("[gws] timeout waiting for response");
              child.stdout?.removeListener("data", onData);
              child.stdout?.removeListener("end", onEnd);
              child.stdout?.removeListener("error", onError);
              resolve({ value: undefined as any, done: true });
            }, 10000); // 10 second timeout

            const onData = (chunk: Buffer) => {
              buffer += chunk.toString();
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                  const msg = JSON.parse(trimmed) as JSONRPCMessage;
                  console.log("[gws] received message:", JSON.stringify(msg));
                  clearTimeout(timeout);
                  child.stdout?.removeListener("data", onData);
                  child.stdout?.removeListener("end", onEnd);
                  child.stdout?.removeListener("error", onError);
                  resolve({ value: msg, done: false });
                  return;
                } catch (error) {
                  console.warn("[gws] failed to parse JSON:", trimmed, error);
                  // Continue reading more data
                }
              }
            };

            const onEnd = () => {
              console.log("[gws] stdout ended");
              clearTimeout(timeout);
              resolve({ value: undefined as any, done: true });
            };

            const onError = (error: Error) => {
              console.error("[gws] stdout error:", error);
              clearTimeout(timeout);
              reject(error);
            };

            child.stdout?.on("data", onData);
            child.stdout?.on("end", onEnd);
            child.stdout?.on("error", onError);
          });
        },
      };
    },
  };
}

// --- HTTP server handlers ---

async function handleMcpPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = await readBody(req);
    console.log("[http] received POST request body:", body);

    let message: JSONRPCMessage;
    try {
      message = JSON.parse(body);
    } catch (error) {
      console.error("[http] invalid JSON:", error);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    // Forward to gws stdio process
    sendToGws(message);

    // Read response from gws
    const responseStream = createGwsMessageStream();
    const iterator = responseStream[Symbol.asyncIterator]();
    const result = await iterator.next();

    if (result.done) {
      console.error("[http] no response from GWS");
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "No response from GWS process" }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end(JSON.stringify(result.value));
    console.log("[http] sent response:", JSON.stringify(result.value));
  } catch (error) {
    console.error("[http] error handling POST:", error);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Internal server error" }));
  }
}

async function handleMcpGet(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Health check endpoint — required for Launchmatic MCP_SERVER detection
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  });
  res.end(JSON.stringify({
    status: "ok",
    name: "google-workspace-mcp-server",
    description: "Google Workspace MCP Server — Gmail, Drive, Calendar, Sheets, Docs",
    transport: "streamable-http",
    version: "1.0.0",
    endpoints: {
      mcp: "/mcp",
      health: "/mcp"
    }
  }));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// --- HTTP server setup ---

const server = createServer(async (req, res) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  console.log(`[http] ${req.method} ${url.pathname}`);

  if (url.pathname === "/mcp") {
    if (req.method === "POST") {
      await handleMcpPost(req, res);
    } else if (req.method === "GET") {
      await handleMcpGet(req, res);
    } else {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
    }
    return;
  }

  // Root health check
  if (url.pathname === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ 
      status: "ok",
      name: "google-workspace-mcp-server",
      version: "1.0.0"
    }));
    return;
  }

  // 404
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

// --- Graceful shutdown ---

process.on("SIGTERM", () => {
  console.log("[server] SIGTERM received, shutting down gracefully");
  server.close(() => {
    if (gwsProcess && gwsProcess.exitCode === null) {
      gwsProcess.kill("SIGTERM");
    }
    process.exit(0);
  });
});

process.on("SIGINT", () => {
  console.log("[server] SIGINT received, shutting down gracefully");
  server.close(() => {
    if (gwsProcess && gwsProcess.exitCode === null) {
      gwsProcess.kill("SIGTERM");
    }
    process.exit(0);
  });
});

// --- Start server ---

server.listen(PORT, () => {
  console.log(`Google Workspace MCP server listening on port ${PORT}`);
  console.log(`MCP endpoint: POST http://localhost:${PORT}/mcp`);
  console.log(`Health check: GET http://localhost:${PORT}/mcp`);
  console.log(`Environment:`);
  console.log(`  GOOGLE_WORKSPACE_CLI_TOKEN: ${process.env.GOOGLE_WORKSPACE_CLI_TOKEN ? 'SET' : 'NOT SET'}`);
  console.log(`  GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE: ${process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE || 'NOT SET'}`);

  // Pre-spawn gws process to check if it works
  try {
    ensureGws();
    console.log("[server] Google Workspace CLI process initialized");
  } catch (error) {
    console.error("[server] Failed to initialize Google Workspace CLI:", error);
  }
});

server.on("error", (error) => {
  console.error("[server] HTTP server error:", error);
  process.exit(1);
});
