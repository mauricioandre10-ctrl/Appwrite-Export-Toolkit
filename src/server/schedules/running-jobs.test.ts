/**
 * Tests para el registro de jobs en ejecución — verifica el store en memoria
 * que mapea scheduleId → jobId, incluyendo set, get y clear.
 */
import { afterEach, describe, expect, it } from "vitest";

import { clearCurrentJob, getCurrentJob, setCurrentJob } from "./running-jobs";

describe("running-jobs registry", () => {
  afterEach(() => {
    clearCurrentJob("sch_a");
    clearCurrentJob("sch_b");
    clearCurrentJob("sch_x");
  });

  it("stores and retrieves a jobId by scheduleId", () => {
    expect(getCurrentJob("sch_a")).toBeUndefined();
    setCurrentJob("sch_a", "job_1");
    expect(getCurrentJob("sch_a")).toBe("job_1");
    setCurrentJob("sch_b", "job_2");
    expect(getCurrentJob("sch_b")).toBe("job_2");
    expect(getCurrentJob("sch_a")).toBe("job_1");
  });

  it("overwrites previous jobId for the same schedule", () => {
    setCurrentJob("sch_x", "job_1");
    setCurrentJob("sch_x", "job_2");
    expect(getCurrentJob("sch_x")).toBe("job_2");
  });

  it("clears a jobId without touching others", () => {
    setCurrentJob("sch_a", "job_1");
    setCurrentJob("sch_b", "job_2");
    clearCurrentJob("sch_a");
    expect(getCurrentJob("sch_a")).toBeUndefined();
    expect(getCurrentJob("sch_b")).toBe("job_2");
  });

  it("returns undefined when nothing is registered", () => {
    expect(getCurrentJob("sch_unknown")).toBeUndefined();
  });
});