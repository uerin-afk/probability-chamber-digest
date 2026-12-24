import fs from "node:fs";
import path from "node:path";

const DATA_DIR = path.resolve("data");
const DIGEST_PATH = path.join(DATA_DIR, "digest.json");

const SOURCES = [
  {
    id: "mof-budget-index",
    agency: "MOF",
    title: "予算・決算（公開インデックス自動抽出）",
    url: "https://www.mof.go.jp/policy/budget/index.html",
    keywords: ["予算", "決算", "概算要求", "補正", "税制", "国債", "財政"],
  },
  {
    id: "mof-top",
    agency: "MOF",
    title: "財務省トップ（新着・制度要点）",
    url: "https://www.mof.go.jp/",
    keywords: ["税制", "予算", "国債", "財政", "財投", "関税", "統計"],
  },
  {
    id: "meti-statistics-index",
    agency: "METI",
    title: "経済産業省 統計インデックス（自動抽出）",
    url: "https://www.meti.go.jp/statistics/index.html",
    keywords: ["鉱工業", "生産", "稼働率", "在庫", "投資", "指数", "確報"],
  },
  {
    id: "meti-top",
    agency: "METI",
    title: "経産省トップ（産業・エネルギー要点）",
    url: "https://www.meti.go.jp/",
    keywords: ["産業", "投資", "エネルギー", "半導体", "中小企業", "貿易"],
  },
];

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
};

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractHeadings(html) {
  const out = [];
  const re = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const t = stripHtml(m[1]);
    if (t && t.length >= 2 && t.length <= 100) out.push(t);
  }
  return [...new Set(out)].slice(0, 8);
}

function extractMatchedLinks(html, baseUrl, keywords) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const href = m[1].trim();
    const label = stripHtml(m[2]);
    if (!label || label.length < 4 || href.startsWith("#") || href.startsWith("javascript:")) {
      continue;
    }
    if (!keywords.some((k) => label.includes(k))) continue;
    try {
      const abs = new URL(href, baseUrl).toString();
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push({ title: label.slice(0, 100), url: abs });
    } catch {
      // skip invalid URL
    }
    if (out.length >= 8) break;
  }
  return out;
}

function extractFigures(text) {
  const matches = text.match(/(?:令和\d+年度?|20\d{2}年)[^。]{0,24}(?:\d[\d,.]*\s*(?:兆|億|万円|%|ポイント|件))/g) || [];
  return [...new Set(matches.map((s) => s.trim()))].slice(0, 8);
}

async function fetchSource(src) {
  const now = new Date().toISOString();
  try {
    const res = await fetch(src.url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      return {
        ok: false,
        fetched_at: now,
        error: `HTTP ${res.status}`,
        headings: [],
        links: [],
        figures: [],
        excerpt: "",
      };
    }
    const html = await res.text();
    const text = stripHtml(html);
    return {
      ok: true,
      fetched_at: now,
      headings: extractHeadings(html),
      links: extractMatchedLinks(html, src.url, src.keywords),
      figures: extractFigures(text),
      excerpt: text.slice(0, 4000),
    };
  } catch (err) {
    return {
      ok: false,
      fetched_at: now,
      error: err.message,
      headings: [],
      links: [],
      figures: [],
      excerpt: "",
    };
  }
}

function loadExisting() {
  if (!fs.existsSync(DIGEST_PATH)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(DIGEST_PATH, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function isManualEntry(item) {
  return Boolean(item?.manual) || String(item?.bill_id || "").includes("manual");
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const existing = loadExisting();
  const today = new Date().toISOString().slice(0, 10);
  const period = today.slice(0, 7);

  // 手動エントリ（または既存でmanualフラグ付きのもの）は保持
  const preserved = existing.filter((item) => isManualEntry(item));
  const prevAutoMap = new Map(
    existing
      .filter((item) => !isManualEntry(item) && item?.bill_id)
      .map((item) => [item.bill_id, item])
  );

  const autoEntries = [];
  for (const src of SOURCES) {
    const billId = `2026-${src.id}`;
    const prev = prevAutoMap.get(billId);
    const fetched = await fetchSource(src);

    const linkSummary = fetched.links
      .slice(0, 4)
      .map((l) => `${l.title} (${l.url})`)
      .join(" / ");

    const summaryNote = fetched.ok
      ? [
          `自動抽出（${today}）`,
          fetched.headings.length ? `見出し: ${fetched.headings.slice(0, 4).join(" / ")}` : "",
          linkSummary ? `関連リンク: ${linkSummary}` : "",
        ]
          .filter(Boolean)
          .join(" | ")
      : `自動取得失敗（${fetched.error}）。前回データがあれば保持。`;

    autoEntries.push({
      bill_id: billId,
      bill_title: src.title,
      source_agency: src.agency,
      source_url: src.url,
      reference_period: period,
      submitted_at: prev?.submitted_at || today,
      status: fetched.ok ? "自動抽出済" : "取得失敗",
      manual: false,
      summary_note: fetched.ok ? summaryNote : prev?.summary_note || summaryNote,
      key_figures: fetched.figures.length ? fetched.figures : prev?.key_figures || [],
      known_gaps: prev?.known_gaps || [
        "HTML入口外のPDF・別表の確定数値",
        "財源・前提条件の注記",
      ],
      digest_meta: {
        fetched_at: fetched.fetched_at,
        ok: fetched.ok,
        headings: fetched.headings,
        links: fetched.links,
        excerpt_length: fetched.excerpt.length,
      },
    });
  }

  // 既存の digest-001 系（手入力雛形）も manual: true 扱いにしたい場合は残す
  const legacySeed = existing.filter(
    (item) =>
      !isManualEntry(item) &&
      String(item?.bill_id || "").endsWith("-digest-001")
  );

  const merged = [...preserved, ...legacySeed, ...autoEntries];
  fs.writeFileSync(DIGEST_PATH, JSON.stringify(merged, null, 2) + "\n", "utf8");
  console.log(
    `Updated ${DIGEST_PATH}: preserved=${preserved.length}, legacySeed=${legacySeed.length}, auto=${autoEntries.length}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
