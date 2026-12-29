"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useRouter } from "next/navigation";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/**
 * Shell accesible para modales de confirmación destructiva:
 * `role="dialog"` + `aria-modal` + título asociado vía `aria-labelledby`,
 * cierre con Escape, foco inicial en el elemento marcado con
 * `data-modal-initial-focus` (el botón seguro: Cancelar, nunca el destructivo)
 * y devolución del foco al elemento previo al cerrar.
 *
 * Escape navega a "/", el mismo destino que el botón Cancelar de los modales
 * de borrado. El foco queda atrapado dentro del diálogo mientras está abierto.
 */
export function ModalShell({
  titleId,
  dialogClassName,
  children,
}: {
  titleId: string;
  dialogClassName?: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) {
      return;
    }

    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (dialog.querySelector<HTMLElement>("[data-modal-initial-focus]") ?? dialog).focus();

    function handleKeyDown(event: KeyboardEvent) {
      // Releer el ref dentro del handler: el narrowing del scope exterior no
      // se propaga a closures y el nodo puede desmontarse entre eventos.
      const current = dialogRef.current;
      if (current === null) {
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        router.push("/");
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const focusables = Array.from(current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) => element.offsetParent !== null,
      );
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey && (active === first || !current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      restoreFocusRef.current?.focus();
    };
  }, [router]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={
          dialogClassName ??
          "mx-4 w-full max-w-lg rounded-[2rem] border border-red-300/30 bg-slate-950 p-8 shadow-2xl shadow-red-900/30"
        }
      >
        {children}
      </div>
    </div>
  );
}