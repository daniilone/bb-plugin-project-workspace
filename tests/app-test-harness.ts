import { afterEach, beforeEach, expect, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import type * as SdkApp from "@get-bb/plugin-sdk/app";
import { resetDraftStore } from "../components/draft-store";
import { resetSessionStore } from "../components/session-store";
import { resetUploadStore } from "../components/upload-store";

// The host download path (export) is mocked: the page reports success and
// tests read the blob to verify the exported JSON.
const { saveFileMock, copyToClipboardMock } = vi.hoisted(() => ({
  saveFileMock: vi.fn(
    async (_request: { fileName: string; blob?: Blob; url?: string }) => "started" as const,
  ),
  copyToClipboardMock: vi.fn(async (_request: { text: string }) => true),
}));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const actual = await importOriginal<typeof SdkApp>();
  return {
    ...actual,
    experimental_saveFile: saveFileMock,
    experimental_copyToClipboard: copyToClipboardMock,
  };
});

// Sonner renders through a host Toaster that slot tests do not mount; spy on
// its API so connection-loss/recovery notifications are assertable.
const { toastMock } = vi.hoisted(() => ({
  toastMock: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: toastMock }));

const app = await loadPluginApp(() => import("../app"));

// Radix context menus position with floating-ui, which needs DOM geometry
// APIs jsdom lacks; no-op stubs keep the menu renderable in tests.
if (typeof globalThis.ResizeObserver === "undefined") {
  class JsdomResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver =
    JsdomResizeObserver as unknown as typeof ResizeObserver;
}
if (typeof DOMRect === "function") {
  // jsdom's DOMRect lacks the static factory Radix uses for virtual anchors.
  const domRect = DOMRect as typeof DOMRect & {
    fromRect?: (rect: DOMRectInit) => DOMRect;
  };
  const fromRect = (rect: DOMRectInit): DOMRect =>
    new DOMRect(rect.x ?? 0, rect.y ?? 0, rect.width ?? 0, rect.height ?? 0);
  if (domRect.fromRect === undefined) {
    domRect.fromRect = fromRect;
  }
}
// CodeMirror measures text with Range rects; jsdom has neither method.
if (typeof Range !== "undefined") {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [] as unknown as DOMRectList,
  });
}
if (typeof HTMLElement !== "undefined" && !HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

// The session store is module-level (it survives navigation by design);
// reset it so tests don't leak remembered dirs/connections into each other.
beforeEach(() => {
  resetSessionStore();
  resetDraftStore();
  resetUploadStore();
  copyToClipboardMock.mockClear();
  toastMock.success.mockClear();
  toastMock.error.mockClear();
  toastMock.info.mockClear();
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Handlers the tested surface never calls; renderSlot's rpc map is complete,
// so stubs keep the typed map satisfied and fail loudly if actually reached.
const neverCalled = (): never => {
  throw new Error("unexpected rpc call");
};

/** Groups start collapsed; expand them all before interacting with a mount. */
const expandAllGroups = async () => {
  // Wait for the group headers (configs loaded), then expand only the collapsed ones.
  await screen.findAllByRole("button", { name: /^(Expand|Collapse) group / });
  const buttons = screen.queryAllByRole("button", { name: /^Expand group / });
  for (const button of buttons) {
    fireEvent.click(button);
  }
};

async function goToFolder(browser: Pick<typeof screen, "getByRole">, side: "local" | "server", path: string) {
  const title = side === "local" ? "Go to local folder" : "Go to server folder";
  fireEvent.click(browser.getByRole("button", { name: side === "local" ? "Choose local path" : "Edit path" }));
  const dialog = within(await screen.findByRole("dialog", { name: title }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Go to path" }), { target: { value: path } });
  fireEvent.click(dialog.getByRole("button", { name: "Go" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).toBeNull());
}

const PROD_VIEW = {
  name: "prod",
  host: "example.com",
  user: "deploy",
  root: "/srv/app",
  connected: false,
  hasPassword: false,
};

export { app, copyToClipboardMock, expandAllGroups, goToFolder, neverCalled, PROD_VIEW, saveFileMock, toastMock };
