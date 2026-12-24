import fs from "node:fs";
import path from "node:path";

const API_KEY = process.env.GEMINI_API_KEY || "";
const DIGEST_MODEL = process.env.DIGEST_MODEL || "gemini-3.8-flash";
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

const DIGEST_SYSTEM_PROMPT = `
あなたは公的機関（財務省・経済産業省）の公開Webページ抜粋から、後段の政策評価AIに渡す「整理済みダイジェストJSON」を作る軽量ETLエージェントです。
【厳守ルール】
1. 入力の抜粋・見出し・リンクに書かれていない数値や事実を捏造しないこと。
2. 4学派の評価・政治的意見・善悪判断は一切書かないこと（事実整理のみ）。
3. summary_note は200文字以内で「このページで何の資料が公開されているか」を簡潔にまとめること。
4. key_figures は抜粋内に明記された重要な数値・基準年月・対象範囲のみを最大5件抽出すること（無ければ空配列 []）。
5. known_gaps は「HTML入口には載っていないが、リンク先のPDF/別表にあると思われる項目」と「本文から読み取れない未公表・未定項目」を区別して最大3〜4件に整理すること。
`.trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  return [...new Set(out)].slice(0, 10);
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
    if (out.length >= 10) break;
  }
  return out;
}

function extractFigures(text) {
  const matches =
    text.match(/(?:令和\d+年度?|20\d{2}年)[^。]{0,24}(?:\d[\d,.]*\s*(?:兆|億|万円|%|ポイント|件))/g) ||
    [];
  return [...new Set(matches.map((s) => s.trim()))].slice(0, 5);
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
      excerpt: text.slice(0, 30000),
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

async function fetchWithRetry(url, options, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);
    if (res.ok) return res;
    const errText = await res.text();
    const isRetryable = res.status === 503 || res.status === 429 || res.status >= 500;
    if (isRetryable && attempt < maxRetries) {
      const waitMs = attempt * 4000;
      console.warn(
        `[digest-llm] API error (${res.status}). Retrying in ${waitMs / 1000}s... (${attempt}/${maxRetries})`
      );
      await sleep(waitMs);
      continue;
    }
    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }
}

async function summarizeWithLightModel(src, fetched) {
  if (!API_KEY || !fetched.ok) return null;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${DIGEST_MODEL}:generateContent?key=${API_KEY}`;
  const linkLines = fetched.links
    .slice(0, 8)
    .map((l) => `- ${l.title}: ${l.url}`)
    .join("\n");

  const userPrompt = `
${DIGEST_SYSTEM_PROMPT}

【出力JSONスキーマ】
{
  "summary_note": "200文字以内の要点まとめ",
  "key_figures": ["明記された数値・基準期間1"],
  "known_gaps": ["[別PDF/表あり] 項目名", "[未公表/未定] 項目名"]
}

【入力データ】
- 所管省庁: ${src.agency}
- タイトル: ${src.title}
- 出典URL: ${src.url}
- 主な見出し: ${fetched.headings.join(" / ") || "なし"}
- 関連リンク:
${linkLines || "なし"}
- 本文抜粋（最大30000文字）:
${fetched.excerpt || "なし"}
`.trim();

  try {
    const res = await fetchWithRetry(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
    });
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return null;
    const parsed = JSON.parse(rawText);
    return {
      summary_note: typeof parsed.summary_note === "string" ? parsed.summary_note.trim() : "",
      key_figures: Array.isArray(parsed.key_figures)
        ? parsed.key_figures.filter(Boolean).slice(0, 5)
        : [],
      known_gaps: Array.isArray(parsed.known_gaps)
        ? parsed.known_gaps.filter(Boolean).slice(0, 4)
        : [],
    };
  } catch (err) {
    console.warn(`[digest-llm] ${src.id} failed, fallback to rule-based: ${err.message}`);
    return null;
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

  // 手動エントリは上書きせずに保持
  const preserved = existing.filter((item) => isManualEntry(item));
  const legacySeed = existing.filter(
    (item) =>
      !isManualEntry(item) &&
      String(item?.bill_id || "").endsWith("-digest-001")
  );
  const prevAutoMap = new Map(
    existing
      .filter((item) => !isManualEntry(item) && item?.bill_id)
      .map((item) => [item.bill_id, item])
  );

  if (!API_KEY) {
    console.warn("[digest-llm] GEMINI_API_KEY not set. Running rule-based extraction only.");
  }

  const autoEntries = [];
  for (const src of SOURCES) {
    const billId = `2026-${src.id}`;
    const prev = prevAutoMap.get(billId);
    console.log(`[digest] Fetching ${src.id} (${src.url})`);
    const fetched = await fetchSource(src);
    const llmDigest = await summarizeWithLightModel(src, fetched);

    const fallbackSummary = fetched.ok
      ? [
          `自動抽出（${today}）`,
          fetched.headings.length ? `見出し: ${fetched.headings.slice(0, 4).join(" / ")}` : "",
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
      status: fetched.ok ? (llmDigest ? "要約済" : "自動抽出済") : "取得失敗",
      manual: false,
      summary_note:
        llmDigest?.summary_note || (fetched.ok ? fallbackSummary : prev?.summary_note || fallbackSummary),
      key_figures:
        llmDigest?.key_figures?.length
          ? llmDigest.key_figures
          : fetched.figures.length
            ? fetched.figures
            : prev?.key_figures || [],
      known_gaps:
        llmDigest?.known_gaps?.length
          ? llmDigest.known_gaps
          : prev?.known_gaps || [
              "[別PDF/表あり] HTML入口外の確定数値・別表",
              "[未公表/未定] 財源・前提条件の注記",
            ],
      digest_meta: {
        fetched_at: fetched.fetched_at,
        ok: fetched.ok,
        summarized_by: llmDigest ? DIGEST_MODEL : "rule-based",
        headings: fetched.headings,
        links: fetched.links,
        excerpt_length: fetched.excerpt.length,
      },
    });
  }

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
