import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ request: null as Request | null, create: vi.fn() }));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: () => {
    if (!state.request) throw new Error("No request context");
    return state.request;
} }));
vi.mock("cloudflare:workers", () => ({ env: { DB: {}, BETTER_AUTH_SECRET: "test-secret", BETTER_AUTH_URL: "https://goldshelf.test" } }));
vi.mock("better-auth", () => ({ betterAuth: state.create }));
import { auth } from "../src/server/lib/auth";
const importInitializations = state.create.mock.calls.length;

beforeEach(() => {
    state.request = null;
    state.create.mockReset().mockImplementation(() => ({
        api: { getSession: vi.fn(async () => ({ user: { id: "user" } })) },
        handler: vi.fn(async () => new Response("ok"))
    }));
});

it("does not initialize auth at import time or for an anonymous request that never needs auth", () => {
    state.request = new Request("https://goldshelf.test/");
    expect(importInitializations).toBe(0);
    expect(state.create).not.toHaveBeenCalled();
});

it("reuses initialization within one request and never shares it with the next request", async () => {
    state.request = new Request("https://goldshelf.test/");
    const first = auth.api;
    expect(auth.api).toBe(first);
    await auth.api.getSession({ headers: state.request.headers });
    expect(state.create).toHaveBeenCalledTimes(1);
    expect(state.create.mock.calls[0][0].advanced.database.validateSchema).toBe(false);
    state.request = new Request("https://goldshelf.test/");
    expect(auth.api).not.toBe(first);
    await auth.api.getSession({ headers: state.request.headers });
    expect(state.create).toHaveBeenCalledTimes(2);
});

it("does not give a subsequent request an earlier request's pending initialization", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    state.create.mockReturnValueOnce({ api: { getSession: () => pending } });
    state.request = new Request("https://goldshelf.test/first");
    const abandoned = auth.api.getSession({ headers: state.request.headers });
    state.request = new Request("https://goldshelf.test/second");
    await expect(auth.api.getSession({ headers: state.request.headers })).resolves.toEqual({ user: { id: "user" } });
    expect(state.create).toHaveBeenCalledTimes(2);
    finish(null);
    await abandoned;
});
