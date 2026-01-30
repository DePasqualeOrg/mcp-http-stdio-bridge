#!/usr/bin/env node

/**
 * MCP HTTP-Stdio Bridge
 *
 * Transparent proxy between stdio and HTTP for MCP servers.
 * Content-agnostic - just forwards raw JSON-RPC messages.
 */

import * as readline from 'readline';
import * as https from 'https';
import * as http from 'http';
import { createParser } from 'eventsource-parser';

interface Config {
  url: URL;
  insecure: boolean;
}

function parseArgs(): Config {
  const args = process.argv.slice(2);
  let urlStr = 'http://localhost:52274/mcp';
  let insecure = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextArg = args[i + 1];
    if (arg === '--url') {
      if (nextArg === undefined || nextArg === '' || nextArg.startsWith('-')) {
        console.error('Error: --url requires a value');
        process.exit(1);
      }
      urlStr = nextArg;
      i++;
    } else if (arg === '--insecure' || arg === '-k') {
      insecure = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
MCP HTTP-Stdio Bridge

Usage:
  mcp-http-stdio-bridge [options]

Options:
  --url <url>    Server URL (default: http://localhost:52274/mcp)
  --insecure     Accept self-signed certificates (disables TLS verification)
  -h, --help     Show this help message
`);
      process.exit(0);
    }
  }

  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    console.error(`Invalid URL: ${urlStr}`);
    process.exit(1);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    console.error(`Unsupported protocol: ${url.protocol}. Use http: or https:`);
    process.exit(1);
  }

  return { url, insecure };
}

// Parse SSE data from a complete response body
function parseSSEResponse(data: string): string[] {
  const messages: string[] = [];
  const parser = createParser({
    onEvent: (event) => {
      if (event.data.trim() !== '') {
        messages.push(event.data);
      }
    },
  });
  parser.feed(data);
  return messages;
}

const REQUEST_TIMEOUT_MS = 30000;
const SSE_INITIAL_RECONNECT_DELAY_MS = 1000;
const SSE_MAX_RECONNECT_DELAY_MS = 30000;

type SSEState = 'idle' | 'connecting' | 'connected';

class Bridge {
  private readonly config: Config;
  private sessionId: string | null = null;
  private sseState: SSEState = 'idle';
  private readonly requestQueue: string[] = [];
  private processing = false;
  private sseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY_MS;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sseRequest: http.ClientRequest | null = null;

  constructor(config: Config) {
    this.config = config;
  }

  private getHttpModule(): typeof http | typeof https {
    return this.config.url.protocol === 'https:' ? https : http;
  }

  private getRequestOptions(): http.RequestOptions & { headers: Record<string, string> } {
    const { hostname, port, pathname, search, protocol } = this.config.url;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };

    if (this.sessionId !== null) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const options: http.RequestOptions & { headers: Record<string, string> } = {
      hostname,
      port: port !== '' ? port : protocol === 'https:' ? 443 : 80,
      path: pathname + search,
      headers,
    };

    if (this.config.insecure && protocol === 'https:') {
      (options as https.RequestOptions).rejectUnauthorized = false;
    }

    return options;
  }

  private async post(body: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const options = this.getRequestOptions();
      options.method = 'POST';

      const req = this.getHttpModule().request(options, (res) => {
        // Capture session ID from response
        const newSessionId = res.headers['mcp-session-id'];
        if (typeof newSessionId === 'string' && newSessionId !== '') {
          this.sessionId = newSessionId;
          this.startSSE();
        }

        let data = '';
        res.on('data', (chunk: Buffer) => {
          data += chunk.toString();
        });
        res.on('end', () => {
          if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
            // Per MCP spec, servers may respond with SSE or plain JSON. Both are valid.
            const contentType = res.headers['content-type'] ?? '';
            if (contentType.includes('text/event-stream')) {
              const messages = parseSSEResponse(data);
              for (const msg of messages) {
                process.stdout.write(`${msg}\n`);
              }
            } else if (data.trim() !== '') {
              process.stdout.write(`${data.trim()}\n`);
            }
            resolve();
          } else {
            // Per MCP spec, HTTP error responses MAY contain a JSON-RPC error body.
            // Forward it so the client receives any error info the server intended to send.
            if (data.trim() !== '') {
              process.stdout.write(`${data.trim()}\n`);
            }
            reject(new Error(`HTTP ${res.statusCode ?? 'unknown'}`));
          }
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });
      req.setTimeout(REQUEST_TIMEOUT_MS);
      req.write(body);
      req.end();
    });
  }

  private startSSE(isScheduledReconnect = false): void {
    if (this.sseState !== 'idle' || this.sessionId === null) return;

    // Cancel any pending reconnect since we're connecting now
    if (this.sseReconnectTimer !== null) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }

    // Reset delay when starting fresh (not from a scheduled reconnect)
    if (!isScheduledReconnect) {
      this.sseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY_MS;
    }

    this.sseState = 'connecting';

    const options = this.getRequestOptions();
    options.method = 'GET';
    options.headers['Accept'] = 'text/event-stream';

    const req = this.getHttpModule().request(options, (res) => {
      // Per MCP spec, 404 means session terminated; 401/403 indicate auth issues.
      // Clear session so we stop reconnecting with invalid credentials.
      const status = res.statusCode ?? 0;
      if (status === 401 || status === 403 || status === 404) {
        console.error(`SSE session error: HTTP ${status}`);
        res.resume(); // Consume response body to free resources
        this.sessionId = null;
        this.sseRequest = null;
        this.sseState = 'idle';
        return;
      }

      // Successfully connected
      this.sseState = 'connected';
      this.sseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY_MS;

      const parser = createParser({
        onEvent: (event) => {
          if (event.data.trim() !== '') {
            process.stdout.write(`${event.data}\n`);
          }
        },
        onRetry: (retry) => {
          this.sseReconnectDelay = Math.min(retry, SSE_MAX_RECONNECT_DELAY_MS);
        },
      });

      res.on('data', (chunk: Buffer) => {
        parser.feed(chunk.toString());
      });

      res.on('end', () => {
        this.sseRequest = null;
        this.sseState = 'idle';
        this.scheduleSSEReconnect();
      });

      res.on('error', (err) => {
        console.error('SSE error:', err.message);
        this.sseRequest = null;
        this.sseState = 'idle';
        this.scheduleSSEReconnect();
      });
    });

    req.on('error', (err) => {
      console.error('SSE connection error:', err.message);
      this.sseRequest = null;
      this.sseState = 'idle';
      this.scheduleSSEReconnect();
    });

    // Use TCP keepalive to detect dead connections without killing idle ones
    req.on('socket', (socket) => {
      socket.setKeepAlive(true, 60000);
    });

    this.sseRequest = req;
    req.end();
  }

  private scheduleSSEReconnect(): void {
    if (this.sessionId === null || this.sseReconnectTimer !== null) return;

    const delay = this.sseReconnectDelay;
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = null;
      this.sseReconnectDelay = Math.min(this.sseReconnectDelay * 2, SSE_MAX_RECONNECT_DELAY_MS);
      this.startSSE(true);
    }, delay);
  }

  private cleanUp(): void {
    if (this.sseReconnectTimer !== null) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (this.sseRequest !== null) {
      this.sseRequest.destroy();
      this.sseRequest = null;
    }
  }

  stop(): void {
    this.sendSessionDelete();
    this.cleanUp();
  }

  // Fire-and-forget DELETE to notify server of intentional session termination.
  // Per MCP spec, clients SHOULD send DELETE when done; servers MAY respond 405.
  private sendSessionDelete(): void {
    if (this.sessionId === null) return;

    const options = this.getRequestOptions();
    options.method = 'DELETE';

    const req = this.getHttpModule().request(options);
    req.on('error', () => {
      // Ignore errors - we're shutting down anyway
    });
    req.end();
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;

    try {
      let message = this.requestQueue.shift();
      while (message !== undefined) {
        try {
          await this.post(message);
        } catch (error) {
          // Transport failure. Exit so client sees EOF, analogous to a broken stdio pipe.
          // Any JSON-RPC error body was already forwarded to stdout in post().
          console.error('Transport error:', (error as Error).message);
          this.cleanUp();
          process.exit(1);
        }
        message = this.requestQueue.shift();
      }
    } finally {
      this.processing = false;
    }
  }

  handleMessage(line: string): void {
    this.requestQueue.push(line);
    this.processQueue().catch(() => {
      // Error already handled in processQueue (exits process)
    });
  }

  start(): void {
    const rl = readline.createInterface({
      input: process.stdin,
      terminal: false,
    });

    rl.on('line', (line) => {
      if (line.trim() !== '') {
        this.handleMessage(line);
      }
    });

    rl.on('close', () => {
      this.stop();
      process.exit(0);
    });
  }
}

const config = parseArgs();
const bridge = new Bridge(config);

// Graceful shutdown on signals
process.on('SIGINT', () => {
  bridge.stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  bridge.stop();
  process.exit(0);
});
process.on('SIGPIPE', () => {
  bridge.stop();
  process.exit(0);
});

bridge.start();
