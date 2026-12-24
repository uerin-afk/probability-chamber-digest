import fs from "node:fs";
import path from "node:path";

const API_KEY = process.env.GEMINI_API_KEY || "";
const DIGEST_MODEL = process.env.DIGEST_MODEL || "gemini-3.8-flash";
const DATA_DIR = path.resolve("data");
const DIGEST_PATH = path.join(DATA_DIR, "digest.json");

// 下層ページ追跡の上限（1〜2段・1ソースあたり最大4ページ・合計抜粋60000字）
const MAX_DEPTH = 2;
const MAX_PAGES_PER_SOURCE = 4;
const MAX_EXCERPT_CHARS = 60000;
const PER_PAGE_EXCERPT_CHARS = 15000;

const SOURCES = [
  {
    id: "mof-budget-index",
    agency: "MOF",
    title: "財務省 予算・決算（下層追跡）",
    url: "https://www.mof.go.jp/policy/budget/index.html",
    allowedPrefixes: ["/policy/budget/"],
    keywords: ["予算", "決算", "概算要求", "補正", "財投", "財政"],
  },
  {
    id: "nta-tax-statistics",
    agency: "NTA",
    title: "国税庁 税務統計（下層追跡）",
    url: "https://www.nta.go.jp/publication/statistics/kokuzeicho/tokei.htm",
    allowedPrefixes: ["/publication/statistics/"],
    keywords: ["統計", "申告", "所得税", "法人税", "消費税", "源泉", "給与", "標本調査"],
  },
  {
    id: "mof-jgbs",
    agency: "MOF",
    title: "財務省 国債・債務管理（下層追跡）",
    url: "https://www.mof.go.jp/jgbs/index.html",
    allowedPrefixes: ["/jgbs/"],
    keywords: ["国債", "発行", "入札", "利回り", "償還", "債務"],
  },
  {
    id: "meti-statistics-index",
    agency: "METI",
    title: "経産省 統計（下層追跡）",
    url: "https://www.meti.go.jp/statistics/index.html",
    allowedPrefixes: ["/statistics/"],
    keywords: ["鉱工業", "生産", "稼働率", "在庫", "投資", "指数", "確報", "速報"],
  },
];

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
};

const DIGEST_SYSTEM_PROMPT = `
あなたは公的機関（財務省・経済産業省）の公開Webページ抜粋（予算・税制・国債・統計の入口＋下層1〜2段）から、後段の政策評価AIに渡す「整理済みダイジェストJSON」を作る軽量ETLエージェントです。
【厳守ルール】
1. 入力の抜粋・見出し・リンクに書かれていない数値や事実を捏造しないこと。
2. 4学派の評価・政治的意見・善悪判断は一切書かないこと（事実整理のみ）。
3. summary_note は200文字以内で「この資料群で何が公開されているか」を簡潔にまとめること。
4. key_figures は抜粋内に明記された重要な数値・基準年月・対象範囲のみを最大5件抽出すること（無ければ空配列 []）。
5. known_gaps は「HTML入口/下層には載っていないが、リンク先のPDF/別表にあると思われる項目」と「本文から読み取れない未公表・未定項目」を区別して最大3〜4件に整理すること。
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
    if (
      !label ||
      label.length < 3 ||
      href.startsWith("#") ||
      href.startsWith("javascript:") ||
      href.startsWith("mailto:")
    ) {
      continue;
    }
    if (!keywords.some((k) => label.includes(k))) continue;
    try {
      const abs = new URL(href, baseUrl);
      abs.hash = "";
      const absStr = abs.toString();
      if (seen.has(absStr)) continue;
      seen.add(absStr);
      out.push({ title: label.slice(0, 100), url: absStr });
    } catch {
      // skip invalid URL
    }
    if (out.length >= 12) break;
  }
  return out;
}

function isCrawlableHtmlUrl(candidateUrl, rootUrl, allowedPrefixes) {
  try {
    const target = new URL(candidateUrl);
    const root = new URL(rootUrl);
    if (target.protocol !== "https:" && target.protocol !== "http:") return false;
    if (target.hostname !== root.hostname) return false;
    const lowerPath = target.pathname.toLowerCase();
    if (/\.(pdf|xlsx?|xls|csv|zip|gz|png|jpe?g|gif|svg|docx?|pptx?|mp4|mp3)$/.test(lowerPath)) {
      return false;
    }
    const prefixes = Array.isArray(allowedPrefixes) ? allowedPrefixes : [];
    return prefixes.some((prefix) => target.pathname.startsWith(prefix));
  } catch {
    return false;
  }
}

function extractFigures(text) {
  const matches =
    text.match(/(?:令和\d+年度?|20\d{2}年)[^。]{0,24}(?:\d[\d,.]*\s*(?:兆|億|万円|%|ポイント|件))/g) ||
    [];
  return [...new Set(matches.map((s) => s.trim()))].slice(0, 5);
}

async function fetchHtmlPage(url) {
  const res = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const contentType = res.headers.get("content-type") || "";
  if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
    throw new Error(`Non-HTML (${contentType})`);
  }
  return await res.text();
}

async function fetchSource(src) {
  const now = new Date().toISOString();
  const visited = new Set();
  const queue = [{ url: src.url, depth: 0, title: src.title }];

  const allHeadings = [];
  const allLinks = [];
  const seenLinkUrls = new Set();
  const excerptChunks = [];
  const crawledPages = [];
  let rootError = "";

  while (queue.length > 0 && crawledPages.length < MAX_PAGES_PER_SOURCE) {
    const current = queue.shift();
    if (!current || visited.has(current.url)) continue;
    visited.add(current.url);

    try {
      const html = await fetchHtmlPage(current.url);
      const text = stripHtml(html);
      const headings = extractHeadings(html);
      const links = extractMatchedLinks(html, current.url, src.keywords);

      crawledPages.push({ url: current.url, depth: current.depth, title: current.title });
      headings.forEach((h) => allHeadings.push(h));

      for (const l of links) {
        if (!seenLinkUrls.has(l.url)) {
          seenLinkUrls.add(l.url);
          allLinks.push(l);
        }
      }

      const chunk = `[depth=${current.depth} url=${current.url}]\n${text.slice(0, PER_PAGE_EXCERPT_CHARS)}`;
      excerptChunks.push(chunk);

      // 1〜2段まで許可ディレクトリ配下のHTML下層ページを追跡
      if (current.depth < MAX_DEPTH) {
        const nextCandidates = links
          .filter(
            (l) =>
              isCrawlableHtmlUrl(l.url, src.url, src.allowedPrefixes) && !visited.has(l.url)
          )
          .slice(0, 2);
        for (const next of nextCandidates) {
          if (queue.length + crawledPages.length >= MAX_PAGES_PER_SOURCE * 2) break;
          queue.push({ url: next.url, depth: current.depth + 1, title: next.title });
        }
      }
    } catch (err) {
      if (current.depth === 0) {
        rootError = err.message;
        break;
      }
      console.warn(`[crawl] skip ${current.url} (depth=${current.depth}): ${err.message}`);
    }
  }

  if (crawledPages.length === 0) {
    return {
      ok: false,
      fetched_at: now,
      error: rootError || "Fetch failed",
      headings: [],
      links: [],
      figures: [],
      excerpt: "",
      crawled_pages: [],
    };
  }

  const combinedExcerpt = excerptChunks.join("\n\n").slice(0, MAX_EXCERPT_CHARS);
  return {
    ok: true,
    fetched_at: now,
    headings: [...new Set(allHeadings)].slice(0, 12),
    links: allLinks.slice(0, 12),
    figures: extractFigures(combinedExcerpt),
    excerpt: combinedExcerpt,
    crawled_pages: crawledPages,
  };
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
    .slice(0, 10)
    .map((l) => `- ${l.title}: ${l.url}`)
    .join("\n");
  const crawledLines = (fetched.crawled_pages || [])
    .map((p) => `- [depth=${p.depth}] ${p.title}: ${p.url}`)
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
- 許可ディレクトリ: ${(src.allowedPrefixes || []).join(", ")}
- 追跡したページ:
${crawledLines || "なし"}
- 主な見出し: ${fetched.headings.join(" / ") || "なし"}
- 関連リンク:
${linkLines || "なし"}
- 本文抜粋（最大${MAX_EXCERPT_CHARS}文字）:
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

  // 手動エントリ・基準シード（*-digest-001）は保持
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
    console.log(
      `[digest] Fetching ${src.id} (prefixes=${(src.allowedPrefixes || []).join(",")}, depth<=${MAX_DEPTH}, maxChars=${MAX_EXCERPT_CHARS}): ${src.url}`
    );
    const fetched = await fetchSource(src);
    const llmDigest = await summarizeWithLightModel(src, fetched);

    const fallbackSummary = fetched.ok
      ? [
          `自動抽出（${today} / ${fetched.crawled_pages.length}ページ）`,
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
        llmDigest?.summary_note ||
        (fetched.ok ? fallbackSummary : prev?.summary_note || fallbackSummary),
      key_figures: llmDigest?.key_figures?.length
        ? llmDigest.key_figures
        : fetched.figures.length
          ? fetched.figures
          : prev?.key_figures || [],
      known_gaps: llmDigest?.known_gaps?.length
        ? llmDigest.known_gaps
        : prev?.known_gaps || [
            "[別PDF/表あり] HTML入口/下層外の確定数値・別表",
            "[未公表/未定] 財源・前提条件の注記",
          ],
      digest_meta: {
        fetched_at: fetched.fetched_at,
        ok: fetched.ok,
        summarized_by: llmDigest ? DIGEST_MODEL : "rule-based",
        headings: fetched.headings,
        links: fetched.links,
        crawled_pages: fetched.crawled_pages || [],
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
