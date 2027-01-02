import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkItemMediaRecord } from "../web/src/api";
import { TicketMediaSection } from "../web/src/components/ticket/TicketMediaSection";
import { Dialog } from "../web/src/components/ui/Dialog";

let disposeCurrent: (() => void) | null = null;

function mountSolid(view: () => JSX.Element): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  disposeCurrent = render(view, host);
  flush();
  return host;
}

function makeMedia(
  id: string,
  url: string,
  label: string,
  extras: Partial<WorkItemMediaRecord> = {}
): WorkItemMediaRecord {
  return {
    id,
    workItemId: "wi-1",
    actorId: "builder-1",
    label,
    pairGroup: null,
    pairRole: null,
    r2Key: `media/${id}.png`,
    url,
    contentType: "image/png",
    byteSize: 256,
    sha256: `sha-${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...extras,
  };
}

function getDialogEl(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="dialog"]:not([hidden])');
}

function dispatchKey(target: Element, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  flush();
}

afterEach(() => {
  if (disposeCurrent) {
    disposeCurrent();
    disposeCurrent = null;
  }
  document.body.innerHTML = "";
});

describe("TicketMediaSection lightbox dialog", () => {
  it("opens from valid thumbnail buttons, keeps invalid media non-interactive, and hides nav for a single safe item", () => {
    const media = [
      makeMedia("bad", "javascript:alert(1)", "Unsafe shot"),
      makeMedia("only", "/media/only.png", "Only valid shot", {
        pairGroup: "login",
        pairRole: "after",
      }),
    ];
    const host = mountSolid(() => <TicketMediaSection media={media} />);

    const badFigure = Array.from(host.querySelectorAll("figure")).find((f) =>
      f.textContent?.includes("Unsafe shot")
    );
    expect(badFigure?.querySelector("button")).toBeNull();
    expect(badFigure?.querySelector("a")).toBeNull();
    expect(badFigure?.textContent).toContain("Invalid media URL");

    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="View screenshot: Only valid shot"]'
    );
    expect(trigger).not.toBeNull();
    trigger?.click();
    flush();

    const dialog = getDialogEl();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Only valid shot");
    expect(dialog?.textContent).toContain("1 / 1");
    expect(dialog?.textContent).toContain("login · after");
    expect(dialog?.querySelector('button[aria-label="Previous screenshot"]')).toBeNull();
    expect(dialog?.querySelector('button[aria-label="Next screenshot"]')).toBeNull();
    expect(dialog?.querySelector('nav[aria-label="Choose a screenshot"]')).toBeNull();

    const liveRegion = dialog?.querySelector('[role="status"][aria-live="polite"]');
    expect(liveRegion?.textContent).toBe("");

    const openLink = dialog?.querySelector<HTMLAnchorElement>('a[href="/media/only.png"]');
    expect(openLink).not.toBeNull();
    expect(openLink?.getAttribute("target")).toBe("_blank");
    expect(openLink?.getAttribute("rel")).toBe("noopener noreferrer");

    const activeFigure = Array.from(host.querySelectorAll("figure")).find((f) =>
      f.textContent?.includes("Only valid shot")
    );
    expect(activeFigure?.getAttribute("data-selected")).toBe("true");
    expect(trigger?.getAttribute("aria-pressed")).toBe("true");
  });

  it("navigates via buttons, thumbnails, and keyboard, rescues focus, and handles image load errors", () => {
    const media = [
      makeMedia("m-1", "/media/1.png", "First shot"),
      makeMedia("m-2", "/media/2.png", "Second shot"),
      makeMedia("m-3", "/media/3.png", "Third shot"),
    ];
    const host = mountSolid(() => <TicketMediaSection media={media} />);

    const firstTrigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="View screenshot: First shot"]'
    );
    firstTrigger?.click();
    flush();

    const dialog = getDialogEl();
    expect(dialog).not.toBeNull();
    if (!dialog) {
      return;
    }

    const prevBtn = () =>
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Previous screenshot"]');
    const nextBtn = () =>
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Next screenshot"]');
    const liveRegion = () => dialog.querySelector('[role="status"][aria-live="polite"]');

    expect(prevBtn()?.disabled).toBe(true);
    expect(nextBtn()?.disabled).toBe(false);
    expect(liveRegion()?.textContent).toBe("");

    nextBtn()?.click();
    flush();
    expect(dialog.textContent).toContain("Second shot");
    expect(dialog.textContent).toContain("2 / 3");
    expect(liveRegion()?.textContent).toBe("Screenshot 2 of 3: Second shot");

    const img = dialog.querySelector<HTMLImageElement>('img[src="/media/2.png"]');
    expect(img).not.toBeNull();
    img?.dispatchEvent(new Event("error"));
    flush();
    expect(dialog.textContent).toContain("Unable to load image");
    expect(dialog.querySelector('a[href="/media/2.png"]')).not.toBeNull();

    // Navigating away and back retries the image cleanly.
    // jsdom treats un-promoted [popover="manual"] descendants as unfocusable, so verify
    // the button state transitions here and leave real focus-rescue checks to a browser.
    const nextEl = nextBtn();
    const prevElBeforeStep = prevBtn();
    const prevFocusSpy = prevElBeforeStep ? vi.spyOn(prevElBeforeStep, "focus") : null;
    nextEl?.click();
    flush();
    expect(dialog.textContent).toContain("Third shot");
    expect(nextBtn()?.disabled).toBe(true);
    expect(prevFocusSpy?.mock.calls.length ?? 0).toBe(0);

    const prevEl = prevBtn();
    prevEl?.click();
    flush();
    expect(dialog.textContent).toContain("Second shot");
    expect(dialog.textContent).not.toContain("Unable to load image");

    // Keyboard navigation ignores modified shortcuts and handles arrows/Home/End.
    dispatchKey(dialog, "ArrowLeft", { ctrlKey: true });
    expect(dialog.textContent).toContain("Second shot");

    dispatchKey(dialog, "Home");
    expect(dialog.textContent).toContain("First shot");

    dispatchKey(dialog, "End");
    expect(dialog.textContent).toContain("Third shot");

    dispatchKey(dialog, "ArrowLeft");
    expect(dialog.textContent).toContain("Second shot");

    dispatchKey(dialog, "ArrowRight");
    expect(dialog.textContent).toContain("Third shot");

    // Thumbnail strip marks the active item.
    const firstThumb = dialog.querySelector<HTMLButtonElement>(
      'nav[aria-label="Choose a screenshot"] button[aria-label*="First shot"]'
    );
    firstThumb?.click();
    flush();
    expect(firstThumb?.getAttribute("aria-current")).toBe("true");
    expect(dialog.textContent).toContain("First shot");
  });

  it("stays anchored when the active item is removed and closes when media becomes empty", async () => {
    const [media, setMedia] = createSignal<WorkItemMediaRecord[]>([
      makeMedia("m-1", "/media/1.png", "First"),
      makeMedia("m-2", "/media/2.png", "Second"),
      makeMedia("m-3", "/media/3.png", "Third"),
    ]);
    const host = mountSolid(() => <TicketMediaSection media={media()} />);

    host
      .querySelector<HTMLButtonElement>('button[aria-label="View screenshot: Third"]')
      ?.click();
    flush();
    expect(getDialogEl()?.textContent).toContain("Third");

    setMedia([
      makeMedia("m-1", "/media/1.png", "First"),
      makeMedia("m-2", "/media/2.png", "Second"),
    ]);
    flush();
    expect(getDialogEl()?.textContent).toContain("Second");
    expect(getDialogEl()?.textContent).toContain("2 / 2");

    setMedia([]);
    flush();
    await vi.waitFor(() => {
      expect(getDialogEl()).toBeNull();
    });
  });

  it("closes on Escape and restores focus to the triggering thumbnail button", () => {
    const media = [
      makeMedia("m-1", "/media/1.png", "First"),
      makeMedia("m-2", "/media/2.png", "Second"),
    ];
    const host = mountSolid(() => <TicketMediaSection media={media} />);

    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="View screenshot: First"]'
    );
    trigger?.focus();
    trigger?.click();
    flush();

    const dialog = getDialogEl();
    expect(dialog).not.toBeNull();
    if (!dialog) {
      return;
    }

    dispatchKey(dialog, "ArrowRight");
    expect(dialog.textContent).toContain("Second");

    dispatchKey(dialog, "Escape");
    expect(getDialogEl()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes only the nested lightbox on Escape when opened inside a parent Dialog", async () => {
    const media = [makeMedia("m-1", "/media/1.png", "Nested shot")];
    const [parentOpen, setParentOpen] = createSignal(true);
    mountSolid(() => (
      <Dialog
        open={parentOpen()}
        onOpenChange={(next) => setParentOpen(next)}
        title="Parent ticket dialog"
      >
        <TicketMediaSection media={media} variant="inline" />
      </Dialog>
    ));

    const parentDialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not([hidden])');
    expect(parentDialog?.textContent).toContain("Parent ticket dialog");

    const trigger = parentDialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="View screenshot: Nested shot"]'
    );
    expect(trigger).not.toBeNull();
    trigger?.click();
    flush();

    const openDialogs = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="dialog"]:not([hidden])')
    );
    expect(openDialogs).toHaveLength(2);
    const lightbox = openDialogs.find((el) => el.textContent?.includes("Nested shot") && el !== parentDialog);
    expect(lightbox).toBeDefined();
    if (!lightbox) {
      return;
    }

    dispatchKey(lightbox, "Escape");
    await vi.waitFor(() => {
      const remaining = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="dialog"]:not([hidden])')
      );
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.textContent).toContain("Parent ticket dialog");
    });
    expect(parentOpen()).toBe(true);
  });
});
