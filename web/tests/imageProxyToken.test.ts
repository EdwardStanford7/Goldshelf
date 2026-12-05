import { expect, it, vi } from "vitest";
import { createImageProxyToken, readImageProxyToken } from "../src/server/lib/imageProxyToken";

it("shares completed signing keys without sharing a pending key import between requests", async () => {
    const secret = "request-owned-key-import-test";
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    let finish!: (key: CryptoKey) => void;
    const pending = new Promise<CryptoKey>((resolve) => { finish = resolve; });
    const imports = vi.spyOn(crypto.subtle, "importKey").mockReturnValueOnce(pending).mockResolvedValue(key);
    const first = createImageProxyToken("https://images.test/one.jpg", "user", secret);
    try {
        // The first request's unfinished import must not block another request.
        const second = await createImageProxyToken("https://images.test/two.jpg", "user", secret);
        expect(imports).toHaveBeenCalledTimes(2);
        expect(await readImageProxyToken(second, "user", secret)).toBe("https://images.test/two.jpg");
        expect(await readImageProxyToken(second, "someone-else", secret)).toBeNull();
        finish(key);
        expect(await readImageProxyToken(await first, "user", secret)).toBe("https://images.test/one.jpg");
        expect(imports).toHaveBeenCalledTimes(2);
    } finally { finish(key); await first; imports.mockRestore(); }
});
