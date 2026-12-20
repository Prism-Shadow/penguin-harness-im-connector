/**
 * Muted stdin secret reader for `penguin world --server <url> auth set <platform> --prompt`.
 * Never echoes secret characters to stdout or stderr.
 *
 * Strict DAG rule: imports ONLY types from `./http-client.js`.
 */
import type { WorldCliIo } from "./http-client.js";

export interface StdinSecretReader {
  readSecret(promptText: string): Promise<string>;
  close(): void;
}

type SecretStream = NodeJS.ReadableStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
};

function createTtySecretReader(
  stream: SecretStream,
  stderr: Pick<WorldCliIo["stderr"], "write">,
): StdinSecretReader {
  return {
    async readSecret(promptText: string): Promise<string> {
      stderr.write(promptText);
      const prevRaw = Boolean(stream.isRaw);
      stream.setRawMode!(true);
      stream.resume();
      return await new Promise<string>((resolve, reject) => {
        let buf = "";
        const finish = (val: string, err?: Error) => {
          stream.removeListener("data", onData);
          stream.removeListener("end", onEnd);
          stream.removeListener("error", onError);
          try {
            stream.setRawMode!(prevRaw);
          } catch {
            // ignore tty restore errors
          }
          stream.pause();
          stderr.write("\n");
          if (err) reject(err);
          else resolve(val.trim());
        };
        const onData = (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          for (const ch of text) {
            if (ch === "\u0003") {
              finish("", new Error("用户已取消输入（Ctrl+C）。"));
              return;
            }
            if (ch === "\r" || ch === "\n") {
              finish(buf);
              return;
            }
            if (ch === "\u007f" || ch === "\b") {
              buf = buf.slice(0, -1);
              continue;
            }
            buf += ch;
          }
        };
        const onEnd = () => finish(buf);
        const onError = (err: Error) => finish("", err);
        stream.on("data", onData);
        stream.on("end", onEnd);
        stream.on("error", onError);
      });
    },
    close() {
      // Nothing persistent held for TTY reader
    },
  };
}

function createPipedSecretReader(stream: SecretStream): StdinSecretReader {
  let buffer = "";
  let ended = false;
  let streamError: Error | null = null;
  const queuedLines: string[] = [];
  const waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];

  const flushLines = () => {
    while (true) {
      const nlIdx = buffer.indexOf("\n");
      if (nlIdx < 0) break;
      const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
      buffer = buffer.slice(nlIdx + 1);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line.trim());
      else queuedLines.push(line.trim());
    }
    if (ended) {
      if (buffer.length > 0) {
        const tail = buffer.replace(/\r$/, "").trim();
        buffer = "";
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(tail);
        else queuedLines.push(tail);
      }
      while (waiters.length > 0) {
        waiters.shift()!.resolve("");
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    flushLines();
  };
  const onEnd = () => {
    ended = true;
    flushLines();
  };
  const onError = (err: Error) => {
    streamError = err;
    while (waiters.length > 0) {
      waiters.shift()!.reject(err);
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("error", onError);
  if (typeof stream.resume === "function") {
    stream.resume();
  }

  return {
    async readSecret(_promptText: string): Promise<string> {
      if (queuedLines.length > 0) return queuedLines.shift()!;
      if (streamError) throw streamError;
      if (ended) return "";
      return await new Promise<string>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    close() {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    },
  };
}

/**
 * Reads secret values from stdin line-by-line without EVER echoing secret characters to stdout/stderr.
 * Supports both interactive TTY (muted raw mode) and piped non-TTY stdin (for scripts & automated tests).
 */
export function createStdinSecretReader(
  io: Pick<WorldCliIo, "stderr" | "stdin">,
): StdinSecretReader {
  const stream = (io.stdin ?? process.stdin) as SecretStream;
  if (stream.isTTY && typeof stream.setRawMode === "function") {
    return createTtySecretReader(stream, io.stderr);
  }
  return createPipedSecretReader(stream);
}
