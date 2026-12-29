/**
 * Tests para pagination.ts — valida la acumulación de páginas, el aviso explícito
 * de truncado cuando se reciben menos registros que el `total` anunciado (M7) y
 * el límite de seguridad.
 */
import { describe, expect, it, vi } from "vitest";

import { listAll, paginateRows, type PaginationTruncation } from "./pagination";

type Page = { total: number; users: Array<{ id: string }> };

/** Fake de list de Appwrite que sirve páginas de `count` items con `total` fijo. */
function fakeList(total: number, pageSize: number, pages?: Page[]): (queries: string[]) => Promise<Page> {
  let call = 0;
  return async () => {
    if (pages) {
      const page = pages[call];
      call += 1;
      if (page) return page;
      // Agotadas las páginas predefinidas: sirve vacías manteniendo el último total.
      const lastTotal = pages[pages.length - 1]?.total ?? 0;
      return { total: lastTotal, users: [] };
    }
    const offset = call * pageSize;
    call += 1;
    const remaining = Math.max(0, total - offset);
    const count = Math.min(pageSize, remaining);
    const users = Array.from({ length: count }, (_, i) => ({ id: `u${offset + i}` }));
    return { total, users };
  };
}

describe("listAll", () => {
  it("acumula todas las páginas hasta agotar el total", async () => {
    const result = await listAll("users", fakeList(250, 100), { limit: 100 });

    expect(result.total).toBe(250);
    expect(result.rows).toHaveLength(250);
  });

  it("no avisa de truncado cuando recibe exactamente el total", async () => {
    const onTruncated = vi.fn();
    await listAll("users", fakeList(150, 100), { limit: 100, onTruncated });

    expect(onTruncated).not.toHaveBeenCalled();
  });

  it("avisa de truncado cuando la API anuncia más registros de los que sirven (M7)", async () => {
    // La API anuncia total=10 pero solo sirve 3 items y luego devuelve página vacía.
    const list = fakeList(0, 0, [
      { total: 10, users: [{ id: "a" }, { id: "b" }, { id: "c" }] },
      { total: 10, users: [] },
    ]);

    const truncations: PaginationTruncation[] = [];
    const result = await listAll("users", list, { limit: 100, onTruncated: (info) => truncations.push(info) });

    expect(result.rows).toHaveLength(3);
    expect(truncations).toHaveLength(1);
    expect(truncations[0]).toEqual({ key: "users", total: 10, received: 3 });
  });

  it("lanza error al superar el safetyLimit", async () => {
    // Página siempre llena: nunca termina naturalmente.
    const list = fakeList(Number.MAX_SAFE_INTEGER, 10);

    await expect(listAll("users", list, { limit: 10, safetyLimit: 30 })).rejects.toThrow("safety limit exceeded");
  });
});

describe("paginateRows", () => {
  it("iterar página a página y emite el total en cada lote", async () => {
    const totals: number[] = [];
    let batches = 0;

    for await (const page of paginateRows("users", fakeList(150, 100), { limit: 100 })) {
      batches += 1;
      totals.push(page.total);
    }

    expect(batches).toBe(2);
    expect(totals).toEqual([150, 150]);
  });

  it("avisa de truncado al terminar con menos filas que el total", async () => {
    const list = fakeList(0, 0, [{ total: 5, users: [{ id: "x" }] }]);
    const onTruncated = vi.fn();
    let receivedRows = 0;

    for await (const page of paginateRows("users", list, { limit: 100, onTruncated })) {
      receivedRows += page.rows.length;
    }

    expect(receivedRows).toBe(1);
    expect(onTruncated).toHaveBeenCalledWith({ key: "users", total: 5, received: 1 });
  });
});