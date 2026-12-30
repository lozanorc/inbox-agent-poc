import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { HttpGmailClient } from "../src/gmail/client.ts";

describe("HttpGmailClient", () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server?.close((error) => (error ? reject(error) : resolve()));
      });
      server = undefined;
    }
  });

  it("sends labelIds separately and encodes q correctly", async () => {
    let capturedUrl: URL | undefined;
    server = http.createServer((req, res) => {
      capturedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ messages: [] }));
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("server_address_error");
    }

    const client = new HttpGmailClient(`http://127.0.0.1:${address.port}`);
    await client.listMessages("token", {
      afterEpochSeconds: 1735550000,
      hasAttachment: true,
      labelIds: ["INBOX"],
    });

    expect(capturedUrl?.searchParams.get("q")).toBe("after:1735550000 has:attachment");
    expect(capturedUrl?.searchParams.getAll("labelIds")).toEqual(["INBOX"]);
  });

  it.each([
    ["stalls", (res: http.ServerResponse) => void res.write('{"messages":[{"id":"a"'), "gmail_timeout"],
    ["is not JSON", (res: http.ServerResponse) => void res.end("<html>"), "gmail_invalid_response"],
    ["has an unexpected shape", (res: http.ServerResponse) => void res.end('{"messages":[{"id":"a"}]}'), "gmail_invalid_response"],
  ])("fails instead of reporting no mail when a 200 response %s", async (_name, respond, code) => {
    server = http.createServer((_req, res) => respond(res));
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as { port: number };
    const client = new HttpGmailClient(`http://127.0.0.1:${port}`, 200);

    await expect(
      client.listMessages("token", { afterEpochSeconds: 1, hasAttachment: true, labelIds: ["INBOX"] }),
    ).rejects.toMatchObject({ safeCode: code });
    server.closeAllConnections();
  });
});
