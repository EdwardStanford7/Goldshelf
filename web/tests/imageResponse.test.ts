import { afterEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("cloudflare:workers", () => ({ env: { IMAGES: { get: state.get } } }));
import { storedImageResponse } from "../src/server/lib/imageResponse";

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("authorized image revalidation", () => {
    it("reuses cached bytes with a bodyless 304 and keeps browser caches private", async () => {
        const cached = new Response("image bytes", { headers: { etag: '"content-version"', "content-type": "image/webp" } });
        vi.stubGlobal("caches", { default: { match: async () => cached.clone() } });
        const request = new Request("https://goldshelf.net/image", { headers: { "if-none-match": 'W/"content-version"' } });
        const response = await storedImageResponse("key", "private, no-cache", "image/jpeg", request);
        expect(response?.status).toBe(304);
        expect(response?.headers.get("cache-control")).toBe("private, no-cache");
        expect(response?.headers.get("vary")).toBe("Cookie");
        expect(await response?.text()).toBe("");
        expect(state.get).not.toHaveBeenCalled();
        const changed = await storedImageResponse("key", "private, no-cache", "image/jpeg", new Request("https://goldshelf.net/image", { headers: { "if-none-match": '"old-version"' } }));
        expect(changed?.status).toBe(200);
        expect(await changed?.text()).toBe("image bytes");
    });
});
