/**
 * Tests de GET /api/health — verifica que expone el estado del scheduler
 * `{ registered, total }` (A18) y que degrada a 0/0 si el scheduler no está
 * disponible (SCHEDULER_DISABLED o runtime no-Node).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  status: { registered: 1, total: 2 } as { registered: number; total: number } | null,
}));

vi.mock("@/server/schedules/scheduler-engine", () => ({
  getSchedulerStatus: vi.fn(() => {
    if (h.status === null) {
      throw new Error("scheduler unavailable");
    }
    return h.status;
  }),
}));

describe("GET /api/health", () => {
  beforeEach(() => {
    h.status = { registered: 1, total: 2 };
  });

  it("exposes scheduler status", async () => {
    const { GET } = await import("./route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      timestamp: string;
      scheduler: { registered: number; total: number };
    };
    expect(body.ok).toBe(true);
    expect(body.timestamp).toBeDefined();
    expect(body.scheduler).toEqual({ registered: 1, total: 2 });
  });

  it("degrades to 0/0 when the scheduler is unavailable", async () => {
    h.status = null;
    const { GET } = await import("./route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; scheduler: { registered: number; total: number } };
    expect(body.ok).toBe(true);
    expect(body.scheduler).toEqual({ registered: 0, total: 0 });
  });
});