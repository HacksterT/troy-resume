const CREDENTIAL_CATEGORIES = ["education", "postgraduate_training", "board_certifications", "additional_certifications", "awards"];
const WORK_TYPES = ["project", "talk", "article", "press"];
const SNIPPET_MAX = 300;
const READ_ONLY = { readOnlyHint: true };
const UNAVAILABLE = "The CV index could not be loaded. Try again later.";

const obj = (properties = {}, extra = {}) => ({ type: "object", properties, ...extra });
const ERROR_PROP = { error: { type: "string" } };

const argsOf = (input) => (input && typeof input === "object" ? input : {});
const tokenize = (text) => String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const clip = (text) => (text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX - 1).trimEnd()}…` : text);
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

export function createIndexLoader(url, fetchImpl = (...a) => globalThis.fetch(...a)) {
  let cached = null;
  return () => {
    cached ??= Promise.resolve()
      .then(() => fetchImpl(url))
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .catch((err) => {
        cached = null;
        throw err;
      });
    return cached;
  };
}

function getProfile(index) {
  const p = index.profile;
  return {
    bio: pick(p, ["name", "title", "summary", "experience"]),
    current_roles: index.career
      .filter((r) => /Present$/.test(r.dates_display))
      .map((r) => pick(r, ["title", "company", "location", "dates_display", "job_description"])),
    focus_areas: p.focus_areas,
    contact_links: p.contact_links,
  };
}

function getCredentials(index, { category }) {
  if (category === undefined || category === null) return { ...index.credentials };
  if (!CREDENTIAL_CATEGORIES.includes(category)) {
    return { error: `Unknown category. Valid categories: ${CREDENTIAL_CATEGORIES.join(", ")}` };
  }
  return { [category]: index.credentials[category] };
}

function searchDocs(index) {
  const isRole = (t) => t.kind === "faculty_role";
  const teachingIds = new Set(index.teaching.filter(isRole).map((r) => r.id));
  const role = (section) => (r) => ({
    section,
    title: `${r.title}, ${r.company} (${r.dates_display})`,
    fields: [r.title, r.company, r.location],
    passages: [r.job_description, ...(r.accomplishments ?? [])],
  });
  const session = (s) => ({
    section: "teaching",
    title: `${s.title}, ${s.organization}`,
    url: s.url,
    fields: [s.title, s.organization],
    passages: [s.summary],
  });
  return [
    ...index.career.filter((r) => !teachingIds.has(r.id)).map(role("career")),
    ...index.teaching.map((t) => (isRole(t) ? role("teaching")(t) : session(t))),
    ...index.work.map((w) => ({
      section: "work",
      title: w.title,
      url: w.url,
      fields: [w.title, w.type, w.date ?? ""],
      passages: [w.summary],
    })),
  ];
}

function searchBackground(index, { query, limit }) {
  if (typeof query !== "string" || !query.trim()) return { error: "query must be a non-empty string." };
  const max = Number.isInteger(limit) ? Math.min(20, Math.max(1, limit)) : 5;
  const words = [...new Set(tokenize(query))];
  const matches = (tokens, word) => tokens.some((t) => t.startsWith(word));

  const results = searchDocs(index)
    .map((doc, order) => {
      const tokens = [...doc.fields, ...doc.passages].flatMap(tokenize);
      const score = words.filter((w) => matches(tokens, w)).length;
      const hit = doc.passages.find((p) => words.some((w) => matches(tokenize(p), w)));
      return { doc, order, score, snippet: clip(hit ?? doc.passages[0] ?? "") };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, max)
    .map(({ doc, snippet }) => pick({ section: doc.section, title: doc.title, snippet, url: doc.url }, ["section", "title", "snippet", "url"]));

  return { query, count: results.length, results };
}

function listWork(index, { type }) {
  if (type !== undefined && type !== null && !WORK_TYPES.includes(type)) {
    return { error: `Unknown type. Valid types: ${WORK_TYPES.join(", ")}` };
  }
  const items = index.work
    .filter((w) => type == null || w.type === type)
    .map((w) => pick(w, ["type", "title", "summary", "date", "year", "url", "video_url"]));
  return { count: items.length, items };
}

export function buildTools(loadIndex) {
  const tool = (def, handler) => ({
    ...def,
    annotations: READ_ONLY,
    async execute(input) {
      let index;
      try {
        index = await loadIndex();
      } catch {
        return { error: UNAVAILABLE };
      }
      try {
        return handler(index, argsOf(input));
      } catch {
        return { error: "The request could not be completed." };
      }
    },
  });

  return [
    tool({
      name: "get_profile",
      title: "Get profile",
      description: "Troy E. Sybert's professional profile: name, title, summary, years of experience, current roles, focus areas, and contact links (including the site contact form).",
      inputSchema: obj({}, { additionalProperties: false }),
      outputSchema: obj({ bio: { type: "object" }, current_roles: { type: "array" }, focus_areas: { type: "array" }, contact_links: { type: "array" }, ...ERROR_PROP }),
    }, getProfile),
    tool({
      name: "get_credentials",
      title: "Get credentials",
      description: "Education, postgraduate training, board certifications, additional certifications, and awards, as listed on troymd.com. Optionally filter to one category.",
      inputSchema: obj({ category: { type: "string", enum: CREDENTIAL_CATEGORIES, description: "Return only this category." } }, { additionalProperties: false }),
      outputSchema: obj({ ...Object.fromEntries(CREDENTIAL_CATEGORIES.map((c) => [c, { type: "array" }])), ...ERROR_PROP }),
    }, getCredentials),
    tool({
      name: "search_background",
      title: "Search background",
      description: "Keyword search across career roles, teaching (faculty roles and CMU AI Pathways session guides facilitated by Troy Sybert), and work (projects, talks, articles, press). Results are ranked by how many query words match.",
      inputSchema: obj({
        query: { type: "string", description: "Keywords, for example \"clinical informatics\"." },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
      }, { required: ["query"], additionalProperties: false }),
      outputSchema: obj({ query: { type: "string" }, count: { type: "integer" }, results: { type: "array" }, ...ERROR_PROP }),
    }, searchBackground),
    tool({
      name: "list_work",
      title: "List work",
      description: "Projects, talks, articles, and press mentions from troymd.com, with dates and links where available (talks link slides as url and a recording as video_url when one exists). Optionally filter by type.",
      inputSchema: obj({ type: { type: "string", enum: WORK_TYPES } }, { additionalProperties: false }),
      outputSchema: obj({ count: { type: "integer" }, items: { type: "array" }, ...ERROR_PROP }),
    }, listWork),
  ];
}

export function detectApi(win = globalThis.window, doc = globalThis.document) {
  if (typeof win?.toolManager?.registerTool === "function") return { kind: "toolManager", target: win.toolManager };
  if (typeof doc?.modelContext?.registerTool === "function") return { kind: "modelContext", target: doc.modelContext };
  return null;
}

export async function registerAll(tools, signal, api = detectApi()) {
  if (!api) return;
  await Promise.all(tools.map(async ({ name, title, description, inputSchema, outputSchema, annotations, execute }) => {
    const def = api.kind === "toolManager"
      ? { name, naturalLanguageProperties: { title, description, inputSchema, outputSchema, annotations }, execute }
      : { name, title, description, inputSchema, outputSchema, annotations, execute };
    try {
      await api.target.registerTool(def, { signal });
    } catch {}
  }));
}

export function init({
  win = globalThis.window,
  doc = globalThis.document,
  fetchImpl,
  indexUrl = new URL("../cv-index.json", import.meta.url),
} = {}) {
  const api = detectApi(win, doc);
  if (!api) return null;
  const controller = new AbortController();
  win?.addEventListener?.("pagehide", (event) => {
    if (!event.persisted) controller.abort();
  });
  const ready = registerAll(buildTools(createIndexLoader(indexUrl, fetchImpl)), controller.signal, api);
  return { controller, ready };
}

if (typeof window !== "undefined" && typeof document !== "undefined") init();
