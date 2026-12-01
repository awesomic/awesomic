import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FreezeRejectedError, type GalleryItem } from "../../api/gallery";
import { useSubmissionDraftStore } from "../../stores/submission-draft-store";
import { type SubmissionApi, useSubmissionDraft } from "../use-submission-draft";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useSubmissionDraftStore.getState().clear();
});

function unmount() {
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
}

function mount(
  api: SubmissionApi,
  onDone: (item: GalleryItem) => void,
  item?: GalleryItem,
  categories: string[] = ["landing-page"],
) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  const draft: { current: ReturnType<typeof useSubmissionDraft> | null } = { current: null };
  function Probe() {
    draft.current = useSubmissionDraft({ categories, item, onDone, api });
    return null;
  }
  mountedRoot = createRoot(container as unknown as HTMLElement);
  act(() => mountedRoot?.render(<Probe />));
  return () => {
    if (!draft.current) throw new Error("probe not mounted");
    return draft.current;
  };
}

describe("useSubmissionDraft", () => {
  test("a retry after a failed cover upload saves the edited fields onto the created case instead of submitting it twice", async () => {
    const created = { id: "case-1", title: "Orbit" } as GalleryItem;
    const edited = { ...created, title: "Orbit v2" } as GalleryItem;
    const withCover = { ...edited, thumbnailUrl: "/trends/case-1/uploads/cover.png" } as GalleryItem;
    const calls = { submit: 0, cover: 0 };
    const updates: { id: string; title?: string; tags?: string[] }[] = [];
    const api = {
      submitGeneration: async () => {
        calls.submit += 1;
        return { item: created };
      },
      replaceMySubmissionCover: async () => {
        calls.cover += 1;
        if (calls.cover === 1) throw new Error("upload interrupted");
        return { item: withCover };
      },
      replaceMySubmissionMotion: async () => ({ item: withCover }),
      updateMySubmission: async (id: string, patch: { title?: string; tags?: string[] }) => {
        updates.push({ id, title: patch.title, tags: patch.tags });
        return { item: edited };
      },
    } as unknown as SubmissionApi;
    const done: GalleryItem[] = [];
    const draft = mount(api, (item) => done.push(item));

    act(() => {
      draft().setLink("https://app.example.test/tasks/0a1b2c3d");
      draft().setTitle("Orbit");
      draft().cover.select(new File([new Uint8Array([137, 80, 78, 71])], "cover.png", { type: "image/png" }));
    });

    await act(() => draft().submit());
    expect(draft().error).toBe("upload interrupted");
    expect(done).toEqual([]);

    act(() => {
      draft().setTitle("Orbit v2");
      draft().setTags("space, motion");
    });
    await act(() => draft().submit());
    expect(calls).toEqual({ submit: 1, cover: 2 });
    expect(updates).toEqual([{ id: "case-1", title: "Orbit v2", tags: ["space", "motion"] }]);
    expect(done).toEqual([withCover]);
  });

  test("a page that can't be frozen keeps the form open and lists each reference to fix", async () => {
    const rejection = { code: "GALLERY_PREFLIGHT_ROOT_ABSOLUTE", ref: "/favicon.ico", referencedFrom: "index.html" };
    const api = {
      submitGeneration: async () => {
        throw new FreezeRejectedError("This page can't be frozen into a showcase yet", [rejection]);
      },
    } as unknown as SubmissionApi;
    const done: GalleryItem[] = [];
    const draft = mount(api, (item) => done.push(item));

    act(() => {
      draft().setLink("https://studio.example.test/share/agent/s1/preview?file=index.html");
      draft().setTitle("Orbit");
      draft().cover.select(new File([new Uint8Array([137, 80, 78, 71])], "cover.png", { type: "image/png" }));
    });
    await act(() => draft().submit());

    expect(draft().freezeRejections).toEqual([rejection]);
    expect(draft().error).toBe("This page can't be frozen into a showcase yet");
    expect(done).toEqual([]);
  });

  function editApi(updates: Record<string, unknown>[]) {
    return {
      submitGeneration: async () => {
        throw new Error("editing must not create a case");
      },
      replaceMySubmissionCover: async () => {
        throw new Error("no cover picked");
      },
      replaceMySubmissionMotion: async () => {
        throw new Error("no clip picked");
      },
      updateMySubmission: async (id: string, patch: Record<string, unknown>) => {
        updates.push(patch);
        return { item: { id } as GalleryItem };
      },
    } as unknown as SubmissionApi;
  }

  const stored = {
    id: "case-2",
    title: "Orbit",
    category: "landing-page",
    thumbnailUrl: "/trends/case-2/uploads/cover.png",
  } as GalleryItem;

  test("a title-only edit leaves the stored link alone, even a legacy non-Awesomic one", async () => {
    for (const submittedUrl of ["https://app.example.test/tasks/0a1b2c3d", "https://legacy.example.com/work"]) {
      const updates: Record<string, unknown>[] = [];
      const draft = mount(editApi(updates), () => {}, { ...stored, submittedUrl } as GalleryItem);

      act(() => draft().setTitle("Orbit v2"));
      await act(() => draft().submit());

      expect(draft().error).toBeNull();
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ title: "Orbit v2" });
      expect(updates[0]).not.toHaveProperty("submittedUrl");
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
    }
  });

  test("an edited link is sent, and a new link must still point at an Awesomic project", async () => {
    const updates: Record<string, unknown>[] = [];
    const item = { ...stored, submittedUrl: "https://legacy.example.com/work" } as GalleryItem;
    const draft = mount(editApi(updates), () => {}, item);

    act(() => draft().setLink("https://elsewhere.example.com/other"));
    await act(() => draft().submit());
    expect(draft().error).toContain("Awesomic project");
    expect(updates).toEqual([]);

    act(() => draft().setLink("https://app.example.test/tasks/0a1b2c3d"));
    await act(() => draft().submit());
    expect(updates[0]?.submittedUrl).toBe("https://app.example.test/tasks/0a1b2c3d?preview=1");
  });

  test("an edit keeps and saves the stored models without asking detection", async () => {
    const updates: Record<string, unknown>[] = [];
    const detect = mock(async () => ({ models: ["codex"], categoryHint: null }));
    const api = { ...editApi(updates), detectTrendModels: detect } as unknown as SubmissionApi;
    const draft = mount(api, () => {}, { ...stored, submittedUrl: TASK_LINK, models: ["claude-code"] } as GalleryItem);

    expect(draft().fields.models).toEqual(["claude-code"]);
    act(() => draft().setModels(["claude-code", "gpt-image-1"]));
    await act(() => draft().submit());
    await waitPastDetection();

    expect(detect).not.toHaveBeenCalled();
    expect(updates[0]?.models).toEqual(["claude-code", "gpt-image-1"]);
  });
});

const TASK_LINK = "https://app.example.test/tasks/0a1b2c3d";
const waitPastDetection = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 450)));

describe("useSubmissionDraft model detection", () => {
  function createApi(detectTrendModels: (url: string) => Promise<{ models: string[]; categoryHint: string | null }>) {
    const submitted: Record<string, unknown>[] = [];
    const api = {
      submitGeneration: async (payload: Record<string, unknown>) => {
        submitted.push(payload);
        return { item: { id: "case-9", title: "Orbit" } as GalleryItem };
      },
      replaceMySubmissionCover: async () => ({ item: { id: "case-9" } as GalleryItem }),
      replaceMySubmissionMotion: async () => ({ item: { id: "case-9" } as GalleryItem }),
      updateMySubmission: async () => ({ item: { id: "case-9" } as GalleryItem }),
      detectTrendModels,
    } as unknown as SubmissionApi;
    return { api, submitted };
  }

  function fillRequired(draft: () => ReturnType<typeof useSubmissionDraft>) {
    act(() => {
      draft().setTitle("Orbit");
      draft().cover.select(new File([new Uint8Array([137, 80, 78, 71])], "cover.png", { type: "image/png" }));
    });
  }

  test("a pasted chat link prefills the models and the suggested category, and submit sends them", async () => {
    const detect = mock(async (_url: string) => ({ models: ["claude-code", "veo-3"], categoryHint: "videos" }));
    const { api, submitted } = createApi(detect);
    const draft = mount(api, () => {}, undefined, ["landing-page", "videos"]);

    fillRequired(draft);
    act(() => draft().setLink(TASK_LINK));
    expect(draft().fields.category).toBe("landing-page");
    await waitPastDetection();

    expect(detect).toHaveBeenCalledWith(TASK_LINK);
    expect(draft().fields.models).toEqual(["claude-code", "veo-3"]);
    expect(draft().fields.category).toBe("videos");
    expect(draft().detecting).toBe(false);

    await act(() => draft().submit());
    expect(submitted[0]).toMatchObject({ models: ["claude-code", "veo-3"], category: "videos" });
  });

  test("the author's own picks win over a detection that lands later", async () => {
    const detect = mock(async (_url: string) => ({ models: ["codex"], categoryHint: "videos" }));
    const { api } = createApi(detect);
    const draft = mount(api, () => {}, undefined, ["landing-page", "videos", "posters"]);

    act(() => {
      draft().setModels(["claude-code"]);
      draft().setCategory("posters");
      draft().setLink(TASK_LINK);
    });
    await waitPastDetection();

    expect(detect).toHaveBeenCalledTimes(1);
    expect(draft().fields.models).toEqual(["claude-code"]);
    expect(draft().fields.category).toBe("posters");
  });

  test("a newer link's detection replaces the auto-filled models and category, even with nothing", async () => {
    const answers: Record<string, { models: string[]; categoryHint: string | null }> = {
      [TASK_LINK]: { models: ["claude-code", "veo-3"], categoryHint: "videos" },
      [`${TASK_LINK}-2`]: { models: ["codex"], categoryHint: "posters" },
      [`${TASK_LINK}-3`]: { models: [], categoryHint: null },
    };
    const detect = mock(async (url: string) => answers[url] ?? { models: [], categoryHint: null });
    const { api } = createApi(detect);
    const draft = mount(api, () => {}, undefined, ["landing-page", "videos", "posters"]);

    act(() => draft().setLink(TASK_LINK));
    await waitPastDetection();
    expect(draft().fields).toMatchObject({ models: ["claude-code", "veo-3"], category: "videos" });

    act(() => draft().setLink(`${TASK_LINK}-2`));
    await waitPastDetection();
    expect(draft().fields).toMatchObject({ models: ["codex"], category: "posters" });

    act(() => draft().setLink(`${TASK_LINK}-3`));
    await waitPastDetection();
    expect(draft().fields).toMatchObject({ models: [], category: "landing-page" });
    expect(detect).toHaveBeenCalledTimes(3);
  });

  test("once the author picks, later detections leave that choice alone", async () => {
    const detect = mock(async (_url: string) => ({ models: ["codex"], categoryHint: "videos" }));
    const { api } = createApi(detect);
    const draft = mount(api, () => {}, undefined, ["landing-page", "videos", "posters"]);

    act(() => draft().setLink(TASK_LINK));
    await waitPastDetection();
    act(() => draft().setModels([]));
    act(() => draft().setCategory("posters"));
    act(() => draft().setLink(`${TASK_LINK}-2`));
    await waitPastDetection();
    expect(detect).toHaveBeenCalledTimes(2);
    expect(draft().fields).toMatchObject({ models: [], category: "posters" });
  });

  test("a failed or still-pending detection never blocks submit", async () => {
    const failing = createApi(async () => {
      throw new Error("detect down");
    });
    const failed = mount(failing.api, () => {});
    fillRequired(failed);
    act(() => failed().setLink(TASK_LINK));
    await waitPastDetection();
    expect(failed().detecting).toBe(false);
    expect(failed().error).toBeNull();
    await act(() => failed().submit());
    expect(failing.submitted[0]).toMatchObject({ models: [] });
    act(() => mountedRoot?.unmount());
    mountedRoot = null;

    const hanging = createApi(() => new Promise(() => {}));
    const pending = mount(hanging.api, () => {});
    fillRequired(pending);
    act(() => pending().setLink(TASK_LINK));
    await waitPastDetection();
    expect(pending().detecting).toBe(true);
    expect(pending().canSubmit).toBe(true);
    await act(() => pending().submit());
    expect(hanging.submitted).toHaveLength(1);
  });

  test("leaving the page and coming back restores the whole draft, picked cover and own picks included", async () => {
    const detect = mock(async (_url: string) => ({ models: ["codex"], categoryHint: "videos" }));
    const { api } = createApi(detect);
    const categories = ["landing-page", "videos", "emails"];
    const cover = new File([new Uint8Array([137, 80, 78, 71])], "cover.png", { type: "image/png" });
    const first = mount(api, () => {}, undefined, categories);
    act(() => {
      first().setLink(TASK_LINK);
      first().setTitle("Koi");
      first().setDescription("Koi an editorial email");
      first().setCategory("emails");
      first().setModels(["claude-code"]);
      first().setTags("Editorial, Email");
      first().cover.select(cover);
    });
    await waitPastDetection();
    unmount();

    const back = mount(api, () => {}, undefined, categories);
    await waitPastDetection();
    expect(back().fields).toEqual({
      link: TASK_LINK,
      title: "Koi",
      description: "Koi an editorial email",
      category: "emails",
      tags: "Editorial, Email",
      models: ["claude-code"],
    });
    expect(back().cover.file).toBe(cover);
    expect(back().cover.previewUrl).not.toBeNull();
    expect(back().canSubmit).toBe(true);
  });

  test("a submitted draft does not come back, and editing a case never fills the new form", async () => {
    const { api, submitted } = createApi(async () => ({ models: [], categoryHint: null }));
    const done: GalleryItem[] = [];
    const draft = mount(api, (item) => done.push(item));
    fillRequired(draft);
    act(() => draft().setLink(TASK_LINK));
    await act(() => draft().submit());
    expect(submitted).toHaveLength(1);
    unmount();

    const edit = mount(api, () => {}, { id: "case-2", title: "Orbit", submittedUrl: TASK_LINK } as GalleryItem);
    act(() => edit().setTitle("Orbit v2"));
    unmount();

    const fresh = mount(api, () => {});
    expect(fresh().fields).toMatchObject({ link: "", title: "", models: [] });
    expect(fresh().cover.file).toBeNull();
  });

  test("a retry after leaving the page updates the case a failed cover upload already created", async () => {
    const calls = { submit: 0, update: 0, cover: 0 };
    const created = { id: "case-1", title: "Orbit" } as GalleryItem;
    const api = {
      submitGeneration: async () => {
        calls.submit += 1;
        return { item: created };
      },
      replaceMySubmissionCover: async () => {
        calls.cover += 1;
        if (calls.cover === 1) throw new Error("upload interrupted");
        return { item: created };
      },
      replaceMySubmissionMotion: async () => ({ item: created }),
      updateMySubmission: async () => {
        calls.update += 1;
        return { item: created };
      },
      detectTrendModels: async () => ({ models: [], categoryHint: null }),
    } as unknown as SubmissionApi;
    const draft = mount(api, () => {});
    fillRequired(draft);
    act(() => draft().setLink(TASK_LINK));
    await act(() => draft().submit());
    expect(draft().error).toBe("upload interrupted");
    unmount();

    const back = mount(api, () => {});
    await act(() => back().submit());
    expect(calls).toEqual({ submit: 1, update: 1, cover: 2 });
  });

  test("only a valid Awesomic link is sent for detection, once the author stops typing", async () => {
    const detect = mock(async (_url: string) => ({ models: [], categoryHint: null }));
    const { api } = createApi(detect);
    const draft = mount(api, () => {});

    act(() => draft().setLink("https://elsewhere.example.com/work"));
    await waitPastDetection();
    expect(detect).not.toHaveBeenCalled();

    act(() => draft().setLink("https://app.example.test/tasks/0a1b"));
    act(() => draft().setLink(TASK_LINK));
    await waitPastDetection();
    expect(detect.mock.calls).toEqual([[TASK_LINK]]);
  });
});
