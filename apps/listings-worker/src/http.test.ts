import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USER_AGENT, politeFetch, politeFetchBytes, resetPoliteFetch } from "./http.js";

function res(status: number, body = "ok", url = "https://a.test/x"): Response {
  const r = new Response(body, { status });
  Object.defineProperty(r, "url", { value: url });
  return r;
}

describe("politeFetch", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPoliteFetch();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends the honest user agent and returns status, text and final url", async () => {
    fetchMock.mockResolvedValueOnce(res(200, "hello", "https://a.test/final"));
    const out = await politeFetch("https://a.test/x");
    expect(out).toEqual({
      status: 200,
      text: "hello",
      url: "https://a.test/final",
    });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)["user-agent"]).toBe(
      USER_AGENT,
    );
    expect(init.redirect).toBe("follow");
  });

  it("spaces requests to the same host by the minimum interval", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(res(200)));
    await politeFetch("https://a.test/1");
    const second = politeFetch("https://a.test/2");
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("spaces concurrent callers for one host and leaves other hosts alone", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(res(200)));
    const a = politeFetch("https://a.test/1");
    const b = politeFetch("https://a.test/2");
    const other = politeFetch("https://b.test/1");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2); // a/1 and b/1
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([a, b, other]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("honours a custom interval", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(res(200)));
    await politeFetch("https://a.test/1", { minIntervalMs: 500 });
    const second = politeFetch("https://a.test/2", { minIntervalMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await second;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries 503 then 429 with 2s, 4s backoff and succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(429))
      .mockResolvedValueOnce(res(200, "done"));
    const p = politeFetch("https://a.test/x");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await p).text).toBe("done");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries network errors and gives up after 3 retries returning the last status", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockImplementation(() => Promise.resolve(res(500, "boom")));
    const p = politeFetch("https://a.test/x");
    await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000);
    const out = await p;
    expect(out.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("throws when every attempt is a network error", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNRESET"));
    const p = politeFetch("https://a.test/x");
    const assertion = expect(p).rejects.toThrow("ECONNRESET");
    await vi.advanceTimersByTimeAsync(14000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not retry a 404", async () => {
    fetchMock.mockResolvedValueOnce(res(404, "gone"));
    const out = await politeFetch("https://a.test/x");
    expect(out.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("politeFetchBytes (AGE-50)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    resetPoliteFetch();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("returns the body as bytes, asks for images, and shares the per-host spacing", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0x00, 0x01]);
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } })),
    );
    await politeFetch("https://img.test/page");
    const second = politeFetchBytes("https://img.test/a.jpg");
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const out = await second;
    expect(out.status).toBe(200);
    expect([...out.body]).toEqual([...bytes]);
    expect(out.contentType).toBe("image/jpeg");
    const init = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((init.headers as Record<string, string>).accept).toMatch(/^image\//);
    expect((init.headers as Record<string, string>)["user-agent"]).toBe(USER_AGENT);
  });

  it("returns a 404 without retrying it", async () => {
    fetchMock.mockResolvedValue(new Response("", { status: 404 }));
    expect((await politeFetchBytes("https://img.test/gone.jpg")).status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
