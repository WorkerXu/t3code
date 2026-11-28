import { gzipSync } from "node:zlib";

const BLOCK = 512;

export function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

export interface TarFixture {
  readonly path: string;
  readonly type?: "file" | "directory" | "symlink" | "hardlink" | "device" | "fifo";
  readonly data?: string;
  readonly linkPath?: string;
  readonly mode?: number;
  readonly format?: "plain" | "ustar" | "pax" | "gnu";
  /** Emits a GNU `K` long-link record before the entry. */
  readonly longLinkPath?: string;
  readonly prefix?: string;
  readonly badChecksum?: boolean;
}

function octal(value: number, width: number): string {
  const text = value.toString(8).padStart(width - 1, "0");
  return `${text.slice(-(width - 1))}\0`;
}

function putString(buffer: Buffer, offset: number, length: number, value: string): void {
  buffer.write(value, offset, Math.min(length, Buffer.byteLength(value)), "utf8");
}

function header(input: {
  readonly name: string;
  readonly size: number;
  readonly typeFlag: string;
  readonly linkName?: string;
  readonly prefix?: string;
  readonly mode?: number;
  readonly badChecksum?: boolean;
}): Buffer {
  const block = Buffer.alloc(BLOCK);
  putString(block, 0, 100, input.name);
  putString(block, 100, 8, octal(input.mode ?? 0o644, 8));
  putString(block, 108, 8, octal(0, 8));
  putString(block, 116, 8, octal(0, 8));
  putString(block, 124, 12, octal(input.size, 12));
  putString(block, 136, 12, octal(0, 12));
  block.fill(0x20, 148, 156);
  block[156] = input.typeFlag.charCodeAt(0);
  putString(block, 157, 100, input.linkName ?? "");
  putString(block, 257, 6, "ustar\0");
  putString(block, 263, 2, "00");
  if (input.prefix !== undefined) putString(block, 345, 155, input.prefix);
  let sum = 0;
  for (const byte of block) sum += byte;
  const checksum = input.badChecksum ? sum + 7 : sum;
  putString(block, 148, 7, `${checksum.toString(8).padStart(6, "0")}\0`);
  block[155] = 0x20;
  return block;
}

function padding(size: number): Buffer {
  const remainder = size % BLOCK;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - remainder);
}

function payload(data: string): Buffer {
  return Buffer.concat([Buffer.from(data, "utf8"), padding(Buffer.byteLength(data))]);
}

function paxRecords(records: Readonly<Record<string, string>>): Buffer {
  return payload(
    Object.entries(records)
      .map(([key, value]) => buildPaxRecord(key, value))
      .join(""),
  );
}

export function buildPaxRecord(key: string, value: string): string {
  const content = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(content) + 1;
  while (String(length).length + Buffer.byteLength(content) !== length) {
    length = String(length).length + Buffer.byteLength(content);
  }
  return `${length}${content}`;
}

function splitUstar(fixture: TarFixture): { name: string; prefix?: string } {
  if (fixture.format !== "ustar") return { name: fixture.path };
  if (fixture.prefix !== undefined) return { name: fixture.path, prefix: fixture.prefix };
  if (Buffer.byteLength(fixture.path) <= 100) return { name: fixture.path };
  const segments = fixture.path.split("/");
  let name = fixture.path;
  let prefix = "";
  for (let index = 1; index < segments.length; index += 1) {
    const candidatePrefix = segments.slice(0, index).join("/");
    const candidateName = segments.slice(index).join("/");
    if (Buffer.byteLength(candidatePrefix) <= 155 && Buffer.byteLength(candidateName) <= 100) {
      prefix = candidatePrefix;
      name = candidateName;
    }
  }
  return prefix.length === 0 ? { name } : { name, prefix };
}

export function buildTar(entries: readonly TarFixture[]): Buffer {
  const blocks: Buffer[] = [];
  for (const fixture of entries) {
    const data = fixture.data ?? "";
    const type = fixture.type ?? "file";
    const typeFlag =
      type === "directory"
        ? "5"
        : type === "symlink"
          ? "2"
          : type === "hardlink"
            ? "1"
            : type === "device"
              ? "3"
              : type === "fifo"
                ? "6"
                : "0";
    const size = type === "file" ? Buffer.byteLength(data) : 0;

    if (fixture.format === "pax") {
      const records = paxRecords({ path: fixture.path });
      blocks.push(
        header({
          name: "pax-header",
          size: records.byteLength - padding(records.byteLength).byteLength,
          typeFlag: "x",
        }),
      );
      blocks.push(records);
    }
    if (fixture.format === "gnu") {
      const longName = Buffer.from(`${fixture.path}\0`, "utf8");
      blocks.push(
        header({
          name: "././@LongLink",
          size: longName.byteLength,
          typeFlag: "L",
        }),
      );
      blocks.push(payload(longName.toString("utf8")));
    }
    if (fixture.format === "gnu" && fixture.longLinkPath !== undefined) {
      const longLink = Buffer.from(`${fixture.longLinkPath}\0`, "utf8");
      blocks.push(
        header({
          name: "././@LongLink",
          size: longLink.byteLength,
          typeFlag: "K",
        }),
      );
      blocks.push(payload(longLink.toString("utf8")));
    }

    const split = splitUstar(fixture);
    const name =
      fixture.format === "pax" || fixture.format === "gnu" ? fixture.path.slice(0, 99) : split.name;
    blocks.push(
      header({
        name,
        size,
        typeFlag,
        ...(fixture.linkPath === undefined ? {} : { linkName: fixture.linkPath }),
        ...(split.prefix === undefined ? {} : { prefix: split.prefix }),
        ...(fixture.mode === undefined ? {} : { mode: fixture.mode }),
        ...(fixture.badChecksum === undefined ? {} : { badChecksum: fixture.badChecksum }),
      }),
    );
    if (type === "file") blocks.push(payload(data));
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(blocks);
}

export function buildTarGz(entries: readonly TarFixture[]): Buffer {
  return gzipSync(buildTar(entries));
}

/** One PAX extended or global header block followed by its records. */
export function paxBlock(records: Readonly<Record<string, string>>, typeFlag: "x" | "g"): Buffer {
  const body = paxRecords(records);
  return Buffer.concat([
    header({
      name: typeFlag === "g" ? "pax_global_header" : "pax-header",
      size: body.byteLength - padding(body.byteLength).byteLength,
      typeFlag,
    }),
    body,
  ]);
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(
  body: string,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain", ...headers },
  });
}

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly redirect: "follow" | "error" | "manual" | undefined;
}

export function recordingFetch(
  handler: (request: RecordedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers;
    if (rawHeaders !== undefined) {
      if (Array.isArray(rawHeaders)) {
        for (const [key, value] of rawHeaders) headers[key.toLowerCase()] = value;
      } else if (typeof rawHeaders === "object") {
        for (const [key, value] of Object.entries(rawHeaders)) {
          headers[key.toLowerCase()] = String(value);
        }
      }
    }
    const request: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : null,
      redirect: init?.redirect,
    };
    requests.push(request);
    return handler(request);
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, requests };
}
