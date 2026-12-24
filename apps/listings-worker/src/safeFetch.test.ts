import { describe, expect, it, vi } from "vitest";
import { MAX_IMAGE_BYTES, isPublicAddress, safeFetchImage, type ImageHop, type ResolvedAddress } from "./http";

const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
const PUBLIC: ResolvedAddress = { address: "93.184.216.34", family: 4 };

/** Fakes: DNS by host, and a hop answering by URL (default: a small JPEG). */
function setup(
  dns: Record<string, ResolvedAddress[]> = { "photos.example.com": [PUBLIC] },
  answer: (url: URL) => Partial<Awaited<ReturnType<ImageHop>>> = () => ({}),
) {
  const resolve = vi.fn(async (host: string) => dns[host] ?? []);
  const hop = vi.fn<ImageHop>(async (url) => ({
    status: 200,
    location: null,
    contentType: "image/jpeg",
    body: jpeg,
    tooLarge: false,
    ...answer(url),
  }));
  const get = (url: string) => safeFetchImage(url, { resolve, hop, minIntervalMs: 0 });
  return { resolve, hop, get };
}

describe("isPublicAddress", () => {
  it.each([
    ["93.184.216.34", true],
    ["8.8.8.8", true],
    ["2606:4700::1111", true],
    ["0.0.0.0", false],
    ["10.1.2.3", false],
    ["127.0.0.1", false],
    ["169.254.169.254", false],
    ["172.16.0.1", false],
    ["172.31.255.255", false],
    ["192.168.1.20", false],
    ["100.64.0.1", false], // CGNAT
    ["100.127.255.255", false],
    ["224.0.0.1", false], // multicast
    ["239.255.255.250", false],
    ["255.255.255.255", false],
    ["::", false],
    ["::1", false],
    ["fd00::1", false], // ULA
    ["fc00::1", false],
    ["fe80::1", false], // link-local
    ["ff02::1", false], // multicast
    ["::ffff:127.0.0.1", false], // IPv4-mapped loopback
    ["::ffff:7f00:1", false],
    ["::ffff:93.184.216.34", true],
    ["::7f00:1", false], // IPv4-compatible
    ["2002:7f00:1::1", false], // 6to4
    ["64:ff9b:1::1", false], // local-use NAT64
    ["2001:0:4136:e378::1", false], // Teredo
    ["not an ip", false],
  ])("%s -> %s", (ip, want) => {
    expect(isPublicAddress(ip)).toBe(want);
  });
});

describe("safeFetchImage", () => {
  it("fetches an https image, connecting to the address DNS returned", async () => {
    const { hop, get } = setup();
    const r = await get("https://photos.example.com/a.jpg");
    expect(r).toEqual({ status: 200, body: jpeg, contentType: "image/jpeg" });
    expect(hop).toHaveBeenCalledTimes(1);
    expect(hop.mock.calls[0]![0].href).toBe("https://photos.example.com/a.jpg");
    expect(hop.mock.calls[0]![1]).toEqual(PUBLIC); // pinned: no second lookup can rebind it
  });

  it("refuses anything but https, and URLs with credentials, without connecting", async () => {
    const { hop, resolve, get } = setup();
    for (const url of ["http://photos.example.com/a.jpg", "ftp://photos.example.com/a.jpg", "file:///etc/hosts", "not a url"])
      expect((await get(url)).refused).toMatch(/https|URL/);
    expect((await get("https://user:pw@photos.example.com/a.jpg")).refused).toMatch(/credentials/);
    expect((await get("https://user@photos.example.com/a.jpg")).refused).toMatch(/credentials/);
    expect(hop).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("refuses private, loopback, link-local, CGNAT, multicast and ULA addresses, literal or resolved", async () => {
    const { hop, get } = setup({
      "lan.example.com": [{ address: "192.168.1.20", family: 4 }],
      "mixed.example.com": [PUBLIC, { address: "10.0.0.1", family: 4 }],
      "ula.example.com": [{ address: "fd12::1", family: 6 }],
      "cgnat.example.com": [{ address: "100.64.1.1", family: 4 }],
      "gone.example.com": [],
    });
    for (const url of [
      "https://127.0.0.1/a.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/a.jpg",
      "https://[fe80::1]/a.jpg",
      "https://[::ffff:127.0.0.1]/a.jpg",
      "https://224.0.0.1/a.jpg",
      "https://lan.example.com/a.jpg",
      "https://mixed.example.com/a.jpg",
      "https://ula.example.com/a.jpg",
      "https://cgnat.example.com/a.jpg",
    ])
      expect((await get(url)).refused, url).toMatch(/not a public address/);
    expect((await get("https://gone.example.com/a.jpg")).refused).toMatch(/no address/);
    expect(hop).not.toHaveBeenCalled();
  });

  it("connects to a public IP literal directly", async () => {
    const { hop, resolve, get } = setup();
    expect((await get("https://93.184.216.34/a.jpg")).status).toBe(200);
    expect(resolve).not.toHaveBeenCalled();
    expect(hop.mock.calls[0]![1]).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("follows up to 3 redirects, re-validating every hop", async () => {
    const dns = {
      "photos.example.com": [PUBLIC],
      "cdn.example.com": [{ address: "93.184.216.35", family: 4 as const }],
      "lan.example.com": [{ address: "192.168.1.20", family: 4 as const }],
    };
    const redirect = (to: string) => ({ status: 302, location: to, contentType: null, body: null });
    // 3 redirects (relative ones too): fine.
    let n = 0;
    let s = setup(dns, (u) => (u.pathname === "/final.jpg" ? {} : redirect(++n === 1 ? "https://cdn.example.com/b" : n === 2 ? "/c" : "/final.jpg")));
    expect((await s.get("https://photos.example.com/a")).status).toBe(200);
    expect(s.hop.mock.calls.map((c) => [c[0].href, c[1].address])).toEqual([
      ["https://photos.example.com/a", "93.184.216.34"],
      ["https://cdn.example.com/b", "93.184.216.35"],
      ["https://cdn.example.com/c", "93.184.216.35"],
      ["https://cdn.example.com/final.jpg", "93.184.216.35"],
    ]);
    // A 4th: refused.
    s = setup(dns, () => redirect("/again"));
    expect((await s.get("https://photos.example.com/a")).refused).toMatch(/redirects/);
    expect(s.hop).toHaveBeenCalledTimes(4);
    // A redirect to a private host or to http: refused before connecting there.
    s = setup(dns, (u) => (u.hostname === "photos.example.com" ? redirect("https://lan.example.com/cam.jpg") : {}));
    expect((await s.get("https://photos.example.com/a")).refused).toMatch(/not a public address/);
    expect(s.hop).toHaveBeenCalledTimes(1);
    s = setup(dns, (u) => (u.hostname === "photos.example.com" ? redirect("http://cdn.example.com/x.jpg") : {}));
    expect((await s.get("https://photos.example.com/a")).refused).toMatch(/https/);
    expect(s.hop).toHaveBeenCalledTimes(1);
  });

  it("requires an image content type and at most 10 MB", async () => {
    expect(MAX_IMAGE_BYTES).toBe(10 * 1024 * 1024);
    let s = setup(undefined, () => ({ contentType: "text/html", body: Buffer.from("<html>") }));
    expect((await s.get("https://photos.example.com/a.jpg")).refused).toMatch(/not an image/);
    s = setup(undefined, () => ({ contentType: null }));
    expect((await s.get("https://photos.example.com/a.jpg")).refused).toMatch(/not an image/);
    s = setup(undefined, () => ({ tooLarge: true, body: null }));
    expect((await s.get("https://photos.example.com/a.jpg")).refused).toMatch(/10 MB/);
    expect(s.hop.mock.calls[0]![2]).toBe(MAX_IMAGE_BYTES);
  });

  it("passes other statuses through for the caller to judge (404 gone, 429 block)", async () => {
    const s = setup(undefined, () => ({ status: 404, contentType: "text/html", body: Buffer.alloc(0) }));
    const r = await s.get("https://photos.example.com/a.jpg");
    expect(r.status).toBe(404);
    expect(r.refused).toBeUndefined();
  });
});
