import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildTools, registerAll, detectApi, init, createIndexLoader } from "../frontend/js/webmcp.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const readText = (p) => readFileSync(`${ROOT}/${p}`, "utf8");
const readJson = (p) => JSON.parse(readText(p));

const CMU_PAGES = readdirSync(`${ROOT}/frontend/cmu`)
  .filter((f) => f.endsWith(".html"))
  .sort((a, b) => (a === "index.html" ? -1 : b === "index.html" ? 1 : a.localeCompare(b)))
  .map((f) => `frontend/cmu/${f}`);
const PROJECT_PAGES = ["frontend/mcp-hackathon.html", "frontend/eleven-to-three.html"];
const CMU_ORGANIZATION = "CMU Health Administration Division";
const pageUrl = (p) => `https://www.troymd.com/${p.replace(/^frontend\//, "").replace(/index\.html$/, "").replace(/\.html$/, "")}`;
const pageMeta = (p) => {
  const html = readText(p);
  return {
    title: html.match(/<title>([^<]+)<\/title>/)[1],
    description: html.match(/name=\\?"description\\?" content=\\?"([^"\\]+)/)[1],
  };
};

const RAW = readText("frontend/cv-index.json");
const INDEX = JSON.parse(RAW);
const TOOL_NAMES = ["get_profile", "get_credentials", "search_background", "list_work"];
const WORK_TYPES = ["project", "talk", "article", "press"];

const tools = (loadIndex = async () => INDEX) => Object.fromEntries(buildTools(loadIndex).map((t) => [t.name, t]));
const call = (name, input, loadIndex) => tools(loadIndex)[name].execute(input, { signal: new AbortController().signal });

function* walk(value, key = "") {
  if (Array.isArray(value)) for (const v of value) yield* walk(v, key);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) yield* walk(v, k);
  else yield [key, value];
}

describe("cv-index.json", () => {
  test("has required top-level keys and non-empty sections", () => {
    for (const key of ["generated_from", "profile", "credentials", "career", "teaching", "work"]) {
      assert.ok(key in INDEX, key);
    }
    assert.ok(INDEX.generated_from.length > 0);
    assert.ok(INDEX.profile.name && INDEX.profile.title && INDEX.profile.summary);
    for (const [k, v] of Object.entries(INDEX.credentials)) assert.ok(v.length > 0, k);
    assert.ok(INDEX.career.length > 0 && INDEX.teaching.length > 0 && INDEX.work.length > 0);
  });

  test("work entries are typed and titled", () => {
    for (const w of INDEX.work) {
      assert.ok(WORK_TYPES.includes(w.type), w.title);
      assert.equal(typeof w.title, "string");
      assert.ok(w.title.length > 0);
    }
  });

  test("every url is absolute https", () => {
    for (const [k, v] of walk(INDEX)) {
      if (k === "url" || k.endsWith("_url")) assert.match(v, /^https:\/\/[^/]+/, `${k}: ${v}`);
    }
  });

  test("no license numbers, DEA, or excluded content", () => {
    for (const s of ["46875", "DEA", "license_number", "medical_licenses", "cortivus.com/contact", "@cortivus", "mcp-hackathon-"]) {
      assert.ok(!RAW.includes(s), s);
    }
  });

  test("page-derived entries list their pages in generated_from", () => {
    for (const p of [...CMU_PAGES, ...PROJECT_PAGES]) assert.ok(INDEX.generated_from.includes(p), p);
    assert.equal(CMU_PAGES.length, 7);
  });

  test("sampled facts appear verbatim in a listed source file", () => {
    const corpus = INDEX.generated_from.map((p) => {
      const text = readText(p);
      return p.endsWith(".json") ? [...walk(JSON.parse(text))].map(([, v]) => String(v)).join("\n") : text;
    }).join("\n");
    const c = INDEX.credentials;
    const facts = [
      ...INDEX.career.flatMap((r) => [r.title, r.company, r.dates_display]),
      ...c.education.map((e) => e.degree),
      ...c.postgraduate_training.map((e) => e.program),
      ...c.board_certifications.map((e) => e.specialty),
      ...c.additional_certifications.map((e) => e.certification),
      ...c.awards.map((e) => e.title),
      ...INDEX.work.filter((w) => w.type !== "project").map((w) => w.title),
      ...INDEX.work.filter((w) => w.type === "project").map((w) => w.summary),
      ...INDEX.work.filter((w) => w.video_url).map((w) => w.video_url),
    ];
    for (const f of facts) assert.ok(corpus.includes(f), `not found in sources: ${f}`);

    const pages = Object.fromEntries([...CMU_PAGES, ...PROJECT_PAGES].map((p) => [pageUrl(p), readText(p)]));
    const fromPages = [
      ...INDEX.teaching.filter((t) => t.kind === "cmu_session").map((t) => [t, [t.title, t.summary, `${t.organization}, AI Pathways. Facilitated by Troy Sybert.`]]),
      ...INDEX.work.filter((w) => w.url in pages).map((w) => [w, [w.title, w.summary]]),
    ];
    assert.equal(fromPages.length, CMU_PAGES.length + PROJECT_PAGES.length);
    for (const [entry, strings] of fromPages) {
      for (const s of strings) assert.ok(pages[entry.url].includes(s), `not found in ${entry.url}: ${s}`);
    }
  });

  test("matches a fresh derivation from the data files", () => {
    const roles = readJson("frontend/data/roles.json").roles;
    const role = (r) => ({
      id: r.id, category: r.category, title: r.title, company: r.company, location: r.location,
      dates_display: r.dates_display, job_description: r.job_description,
      accomplishments: r.accomplishments ?? (r.accomplishments_sections ?? []).flatMap((s) => s.items),
    });
    assert.deepEqual(INDEX.career, roles.map(role));
    const sessions = CMU_PAGES.map((p) => {
      const { title, description } = pageMeta(p);
      return { kind: "cmu_session", title, organization: CMU_ORGANIZATION, summary: description, url: pageUrl(p) };
    });
    assert.deepEqual(INDEX.teaching, [
      ...roles.filter((r) => r.category === "academic").map((r) => ({ kind: "faculty_role", ...role(r) })),
      ...sessions,
    ]);

    const creds = readJson("frontend/data/credentials.json");
    const abs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k.endsWith("_url") ? new URL(v, "https://www.troymd.com/").href : v]));
    for (const k of ["education", "postgraduate_training", "board_certifications", "additional_certifications"]) {
      assert.deepEqual(INDEX.credentials[k], creds[k].map(abs), k);
    }
    assert.deepEqual(INDEX.credentials.awards, readJson("frontend/data/volunteer.json").awards);

    const profile = readJson("frontend/data/profile.json");
    assert.deepEqual(INDEX.profile.focus_areas, profile.skills);
    assert.deepEqual(INDEX.profile.experience, profile.experience);
    assert.deepEqual(INDEX.profile.contact_links.slice(0, -1), profile.social_media);
    const form = INDEX.profile.contact_links.at(-1);
    assert.equal(form.url, "https://www.troymd.com/#contact");
    assert.ok(readText("frontend/index.html").replace(/\s+/g, " ").includes(form.description));

    const pubs = readJson("frontend/data/publications.json");
    const tech = readJson("frontend/data/technology.json");
    const projects = tech.categories.flatMap((c) => c.projects);
    const byType = (t) => INDEX.work.filter((w) => w.type === t);
    const pageProjects = PROJECT_PAGES.map((p) => {
      const { title, description } = pageMeta(p);
      return [title, description, pageUrl(p)];
    });
    assert.deepEqual(
      byType("project").map((w) => [w.title, w.summary, w.url]),
      [...projects.map((p) => [p.name, p.solution, p.link]), ...pageProjects],
    );
    assert.deepEqual(byType("article").map((w) => [w.title, w.date, w.url]), pubs.publications.map((p) => [p.title, p.date, p.url]));
    const site = (u) => (u ? new URL(u, "https://www.troymd.com/").href : undefined);
    assert.deepEqual(
      byType("talk").map((w) => [w.title, w.url, w.video_url]),
      pubs.presentations.map((p) => [p.title, site(p.slides_pdf ?? p.video_url), p.slides_pdf ? p.video_url : undefined]),
    );
    assert.deepEqual(byType("press").map((w) => [w.title, w.date, w.url]), pubs.press_mentions.map((p) => [p.title, p.date, p.url]));
  });
});

describe("tool handlers", () => {
  test("every tool is read-only with schemas", () => {
    const list = buildTools(async () => INDEX);
    assert.deepEqual(list.map((t) => t.name), TOOL_NAMES);
    for (const t of list) {
      assert.equal(t.annotations.readOnlyHint, true, t.name);
      assert.equal(t.inputSchema.type, "object");
      assert.equal(t.outputSchema.type, "object");
      assert.ok(t.description && t.title);
    }
  });

  test("get_profile returns bio, current roles, focus areas, contact links", async () => {
    const out = await call("get_profile", undefined);
    assert.equal(out.bio.name, INDEX.profile.name);
    assert.deepEqual(out.bio.experience, INDEX.profile.experience);
    assert.deepEqual(out.current_roles.map((r) => r.title), ["Physician Informaticist"]);
    assert.ok(out.current_roles.every((r) => r.dates_display.endsWith("Present")));
    assert.ok(out.focus_areas.includes("Clinical Informatics"));
    assert.ok(out.contact_links.some((l) => l.url === "https://www.troymd.com/#contact"));
  });

  test("get_credentials returns all, one category, or an error", async () => {
    const all = await call("get_credentials", {});
    assert.deepEqual(Object.keys(all).sort(), Object.keys(INDEX.credentials).sort());
    const boards = await call("get_credentials", { category: "board_certifications" });
    assert.deepEqual(Object.keys(boards), ["board_certifications"]);
    assert.equal(boards.board_certifications[1].specialty, "Clinical Informatics");
    const bad = await call("get_credentials", { category: "medical_licenses" });
    assert.match(bad.error, /education, postgraduate_training, board_certifications, additional_certifications, awards/);
    assert.ok((await call("get_credentials", null)).education);
  });

  test("search_background ranks, bounds, and validates", async () => {
    const out = await call("search_background", { query: "Clinical Informatics" });
    assert.equal(out.query, "Clinical Informatics");
    assert.ok(out.count > 0 && out.count <= 5);
    assert.equal(out.count, out.results.length);
    for (const r of out.results) {
      assert.ok(["career", "teaching", "work"].includes(r.section));
      assert.ok(r.title && typeof r.snippet === "string" && r.snippet.length <= 300);
      if (r.url) assert.match(r.url, /^https:\/\//);
    }
    assert.match(`${out.results[0].title} ${out.results[0].snippet}`.toLowerCase(), /clinical[\s\S]*informatics|informatics[\s\S]*clinical/);

    const teaching = await call("search_background", { query: "Health Informatics courses" });
    assert.equal(teaching.results[0].section, "teaching");

    const cmu = await call("search_background", { query: "CMU", limit: 20 });
    assert.equal(cmu.count, CMU_PAGES.length);
    for (const r of cmu.results) {
      assert.equal(r.section, "teaching");
      assert.match(r.url, /^https:\/\/www\.troymd\.com\/cmu\//);
      assert.ok(r.title.endsWith(`, ${CMU_ORGANIZATION}`), r.title);
    }
    const copilot = await call("search_background", { query: "Copilot office hours" });
    assert.equal(copilot.results[0].url, "https://www.troymd.com/cmu/copilot");

    assert.ok((await call("search_background", { query: "healthcare", limit: 2 })).count <= 2);
    assert.ok((await call("search_background", { query: "healthcare", limit: 500 })).count <= 20);
    assert.equal((await call("search_background", { query: "healthcare", limit: 0 })).count, 1);

    assert.deepEqual(await call("search_background", { query: "zzqxv" }), { query: "zzqxv", count: 0, results: [] });
    for (const input of [{ query: "" }, { query: "   " }, { query: 42 }, { query: ["ai"] }, {}, undefined]) {
      assert.ok((await call("search_background", input)).error, JSON.stringify(input));
    }
  });

  test("list_work filters by type and rejects unknown types", async () => {
    const all = await call("list_work", undefined);
    assert.equal(all.count, INDEX.work.length);
    const talks = await call("list_work", { type: "talk" });
    assert.ok(talks.count > 0 && talks.items.every((i) => i.type === "talk"));
    assert.equal(talks.items[0].url, "https://www.troymd.com/assets/presentations/Quillen_AI_2026.pdf");
    const mhca = talks.items.find((i) => i.title === "Organizational Change via Provider Engagement");
    assert.equal(mhca.url, "https://www.troymd.com/assets/presentations/August2022.pdf");
    assert.match(mhca.video_url, /^https:\/\/youtu\.be\//);
    const projects = (await call("list_work", { type: "project" })).items.map((i) => i.url);
    for (const p of PROJECT_PAGES) assert.ok(projects.includes(pageUrl(p)), p);
    assert.ok(!projects.some((u) => /mcp-hackathon-/.test(u ?? "")));
    assert.match((await call("list_work", { type: "podcast" })).error, /project, talk, article, press/);
  });

  test("index load failure returns { error } and a later call retries", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) throw new Error("offline");
      return { ok: true, json: async () => INDEX };
    };
    const loader = createIndexLoader("https://example.test/cv-index.json", fetchImpl);
    for (const name of TOOL_NAMES) {
      calls = 0;
      const fresh = createIndexLoader("https://example.test/cv-index.json", fetchImpl);
      assert.equal(typeof (await call(name, {}, fresh)).error, "string", name);
    }
    calls = 0;
    assert.ok((await call("get_profile", {}, loader)).error);
    assert.equal((await call("get_profile", {}, loader)).bio.name, INDEX.profile.name);
    await call("list_work", {}, loader);
    assert.equal(calls, 2);

    const notOk = createIndexLoader("x", async () => ({ ok: false, status: 404 }));
    assert.ok((await call("list_work", {}, notOk)).error);
  });
});

describe("feature detection and registration", () => {
  const mockWindow = () => {
    const listeners = {};
    return { listeners, addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); } };
  };
  const mockRegistry = (impl) => {
    const calls = [];
    return { calls, registerTool(tool, options) { calls.push({ tool, options }); return impl ? impl() : Promise.resolve(); } };
  };
  const countingFetch = () => {
    const f = async () => { f.calls += 1; return { ok: true, json: async () => INDEX }; };
    f.calls = 0;
    return f;
  };

  test("neither API: init does nothing", async () => {
    const win = mockWindow();
    const fetchImpl = countingFetch();
    assert.equal(detectApi(win, {}), null);
    assert.equal(detectApi({ toolManager: {} }, { modelContext: { getTools() {} } }), null);
    assert.equal(init({ win, doc: { modelContext: {} }, fetchImpl }), null);
    assert.equal(fetchImpl.calls, 0);
    assert.deepEqual(win.listeners, {});
  });

  test("document.modelContext: flat Chrome shape with signal", async () => {
    const win = mockWindow();
    const modelContext = mockRegistry();
    const fetchImpl = countingFetch();
    const { ready } = init({ win, doc: { modelContext }, fetchImpl });
    await ready;
    assert.equal(fetchImpl.calls, 0);
    assert.deepEqual(modelContext.calls.map((c) => c.tool.name), TOOL_NAMES);
    for (const { tool, options } of modelContext.calls) {
      for (const k of ["title", "description", "inputSchema", "outputSchema", "annotations", "execute"]) assert.ok(tool[k], k);
      assert.equal(tool.naturalLanguageProperties, undefined);
      assert.ok(options.signal instanceof AbortSignal);
    }
    const out = await modelContext.calls[0].tool.execute(undefined, {});
    assert.equal(out.bio.name, INDEX.profile.name);
    assert.equal(fetchImpl.calls, 1);
  });

  test("window.toolManager: naturalLanguageProperties shape; preferred over modelContext", async () => {
    const win = mockWindow();
    win.toolManager = mockRegistry();
    const modelContext = mockRegistry();
    await init({ win, doc: { modelContext }, fetchImpl: countingFetch() }).ready;
    assert.equal(modelContext.calls.length, 0);
    assert.deepEqual(win.toolManager.calls.map((c) => c.tool.name), TOOL_NAMES);
    for (const { tool, options } of win.toolManager.calls) {
      assert.deepEqual(Object.keys(tool).sort(), ["execute", "name", "naturalLanguageProperties"]);
      const nlp = tool.naturalLanguageProperties;
      for (const k of ["title", "description", "inputSchema", "outputSchema", "annotations"]) assert.ok(nlp[k], k);
      assert.equal(nlp.annotations.readOnlyHint, true);
      assert.ok(options.signal instanceof AbortSignal);
    }
  });

  test("pagehide aborts the signal only when not persisted", async () => {
    const win = mockWindow();
    const modelContext = mockRegistry();
    await init({ win, doc: { modelContext }, fetchImpl: countingFetch() }).ready;
    const signals = modelContext.calls.map((c) => c.options.signal);
    const [onPageHide] = win.listeners.pagehide;
    onPageHide({ persisted: true });
    assert.ok(signals.every((s) => !s.aborted));
    onPageHide({ persisted: false });
    assert.ok(signals.every((s) => s.aborted));
  });

  test("registration rejection or throw does not propagate or log", async () => {
    const original = { ...console };
    const logged = [];
    for (const m of ["log", "warn", "error", "info", "debug"]) console[m] = (...a) => logged.push(a);
    try {
      const rejecting = mockRegistry(() => Promise.reject(new DOMException("duplicate", "InvalidStateError")));
      await init({ win: mockWindow(), doc: { modelContext: rejecting }, fetchImpl: countingFetch() }).ready;
      assert.equal(rejecting.calls.length, 4);
      const throwing = { registerTool() { throw new Error("sync"); } };
      await registerAll(buildTools(async () => INDEX), new AbortController().signal, { kind: "modelContext", target: throwing });
      await registerAll(buildTools(async () => INDEX), undefined, null);
    } finally {
      Object.assign(console, original);
    }
    assert.deepEqual(logged, []);
  });
});
