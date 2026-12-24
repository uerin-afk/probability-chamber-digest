import fs from "node:fs";
import path from "node:path";
import pdfParse from "pdf-parse";

const MAX_PDF_BYTES = 5 * 1024 * 1024; // 5MB上限（超えたらスキップ）
const MIN_TEXT_CHARS = 100; // これ未満なら画像PDFとみなしてスキップ
const MIN_CHARS_PER_PAGE = 30; // 1ページあたりの文字数が少なすぎる場合もスキップ

const API_KEY = process.env.GEMINI_API_KEY || "";
const DIGEST_MODEL = process.env.DIGEST_MODEL || "gemini-3.8-flash";
const DATA_DIR = path.resolve("data");
const DIGEST_PATH = path.join(DATA_DIR, "digest.json");

// 下層ページ追跡上限
const MAX_DEPTH = 3;
const MAX_PAGES_PER_SOURCE = 6;
const MAX_EXCERPT_CHARS = 60000;
const PER_PAGE_EXCERPT_CHARS = 10000;
const MAX_PDFS_PER_SOURCE = 2; // 1ソースあたり最大2本までPDFを読む

const SOURCES = [
  {
    id: "mof-budget-index",
    agency: "MOF",
    title: "財務省 令和8年度予算のポイント（PDF直指定）",
    url: "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2026/seifuan2026/01.pdf",
    allowedPrefixes: ["/policy/budget/"],
    keywords: ["予算", "概算要求", "補正", "財投", "財政", "ポイント"],
    maxDepth: 3,
    maxPages: 6,
  },
  {
    id: "mof-jgbs",
    agency: "MOF",
    title: "財務省 我が国の財務状況（PDF直指定）",
    url: "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2026/seifuan2026/04.pdf",
    allowedPrefixes: ["/jgbs/"],
    keywords: ["国債", "発行", "入札", "利回り", "償還", "債務"],
    maxDepth: 3,
    maxPages: 6,
  },
  {
    id: "meti-statistics-index",
    agency: "METI",
    title: "経産省 統計（下層追跡＋PDF）",
    url: "https://www.meti.go.jp/statistics/index.html",
    allowedPrefixes: ["/statistics/"],
    keywords: ["鉱工業", "生産", "稼働率", "在庫", "投資", "指数", "確報", "速報"],
    maxDepth: 3,
    maxPages: 6,
  },
];

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
};

const DIGEST_SYSTEM_PROMPT = `
あなたは公的機関（財務省・経済産業省）の公開WebページおよびPDF抜粋（最大3段）から、後段の政策評価AIに渡す「整理済みダイジェストJSON」を作る軽量ETLエージェントです。
【厳守ルール】
1. 入力の抜粋・見出し・リンクに書かれていない数値や事実を捏造しないこと。
2. 4学派の評価・政治的意見・善悪判断は一切書かないこと（事実整理のみ）。
3. summary_note は200文字以内で「この資料群で何が公開されているか」を簡潔にまとめること。
4. key_figures は抜粋内に明記された重要な数値・基準年月・対象範囲のみを最大5件抽出すること（無ければ空配列 []）。
5. known_gaps は「HTML入口/下層には載っていないが、リンク先のPDF/別表にあると思われる項目」と「本文から読み取れない未公表・未定項目」を区別して最大3〜4件に整理すること。
`.trim();

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractLinks(html, baseUrl) {
  const links = [];
  const regex = /<a\s+[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const absUrl = new URL(match[1].trim(), baseUrl).href;
      const text = stripHtml(match[2]).slice(0, 120);
      links.push({ url: absUrl, text });
    } catch {
      // 無効URLは無視
    }
  }
  return links;
}

function isAllowedHtmlUrl(urlStr, source) {
  try {
    const u = new URL(urlStr);
    const origin = new URL(source.url).origin;
    if (u.origin !== origin) return false;
    if (!source.allowedPrefixes.some((p) => u.pathname.startsWith(p))) return false;
    if (/\.(pdf|xlsx|xls|csv|zip|doc|docx|ppt|pptx|jpg|png|gif)$/i.test(u.pathname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isAllowedPdfUrl(urlStr, source) {
  try {
    const u = new URL(urlStr);
    const origin = new URL(source.url).origin;
    if (u.origin !== origin) return false;
    if (!source.allowedPrefixes.some((p) => u.pathname.startsWith(p))) return false;
    return u.pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return false;
  }
}

async function fetchHtmlPage(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("text/html") && !ct.includes("application/xhtml")) {
    throw new Error(`Not HTML (${ct})`);
  }
  const html = await res.text();
  return { html, text: stripHtml(html).slice(0, PER_PAGE_EXCERPT_CHARS) };
}

async function fetchPdfText(url, maxChars = PER_PAGE_EXCERPT_CHARS) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) {
    return { skipped: true, reason: `HTTP ${res.status}`, text: "" };
  }

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("pdf") && !url.toLowerCase().endsWith(".pdf")) {
    return { skipped: true, reason: "PDFではない", text: "" };
  }

  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > MAX_PDF_BYTES) {
    return {
      skipped: true,
      reason: `サイズ超過 (${(contentLength / 1024 / 1024).toFixed(2)}MB > 5MB)`,
      text: "",
    };
  }

  const arrayBuffer = await res.arrayBuffer();
  if (arrayBuffer.byteLength > MAX_PDF_BYTES) {
    return {
      skipped: true,
      reason: `実サイズ超過 (${(arrayBuffer.byteLength / 1024 / 1024).toFixed(2)}MB > 5MB)`,
      text: "",
    };
  }

  try {
    const data = await pdfParse(Buffer.from(arrayBuffer));
    const text = (data.text || "").replace(/\s+/g, " ").trim();
    const numPages = Math.max(data.numpages || 1, 1);

    if (text.length < MIN_TEXT_CHARS || text.length / numPages < MIN_CHARS_PER_PAGE) {
      return {
        skipped: true,
        reason: `画像PDFの可能性大（${text.length}文字 / ${numPages}ページ）`,
        text: "",
      };
    }

    return {
      skipped: false,
      reason: null,
      pages: numPages,
      text: text.slice(0, maxChars),
    };
  } catch (err) {
    return { skipped: true, reason: `PDF解析エラー: ${err.message}`, text: "" };
  }
}

async function crawlSource(source) {
  async function crawlSource(source) {
  if (source.url.toLowerCase().endsWith(".pdf")) {
    const res = await fetchPdfText(source.url, PER_PAGE_EXCERPT_CHARS);
    if (res.skipped) {
      console.log(`PDFスキップ: ${source.url} (${res.reason})`);
      return {
        excerpt: "",
        skippedPdfs: [`${source.title}: ${res.reason}`],
      };
    }
    console.log(`PDF直指定 取得OK: ${source.url} (${res.pages}p / ${res.text.length}文字)`);
    return {
      excerpt: `[PDF ${res.pages}p] ${source.title} (${source.url})\n${res.text}`,
      skippedPdfs: [],
    };
  }
  const visited = new Set();
  const queue = [{ url: source.url, depth: 0 }];
  const excerpts = [];
  const pdfCandidates = [];
  const skippedPdfs = [];
  let totalChars = 0;

  async function crawlSource(source) {
  // URLが直接 .pdf の場合は、HTML巡回をスキップしてそのPDFだけ直接読む
  if (source.url.toLowerCase().endsWith(".pdf")) {
    const res = await fetchPdfText(source.url, PER_PAGE_EXCERPT_CHARS);
    if (res.skipped) {
      console.log(`PDFスキップ: ${source.url} (${res.reason})`);
      return {
        excerpt: "",
        skippedPdfs: [`${source.title}: ${res.reason}`],
      };
    }
    console.log(`PDF直指定 取得OK: ${source.url} (${res.pages}p / ${res.text.length}文字)`);
    return {
      excerpt: `[PDF ${res.pages}p] ${source.title} (${source.url})\n${res.text}`,
      skippedPdfs: [],
    };
  }

  const visited = new Set();
  const queue = [{ url: source.url, depth: 0 }];
  const excerpts = [];
  const pdfCandidates = [];
  const skippedPdfs = [];
  let totalChars = 0;

  while (queue.length > 0 && visited.size < (source.maxPages || MAX_PAGES_PER_SOURCE)) {
    const { url, depth } = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);

    try {
      const { html, text } = await fetchHtmlPage(url);
      if (totalChars < MAX_EXCERPT_CHARS) {
        const chunk = `[HTML depth=${depth}] ${url}\n${text}`;
        excerpts.push(chunk);
        totalChars += chunk.length;
      }

      const links = extractLinks(html, url);
      for (const link of links) {
        const matched = source.keywords.some((kw) => link.text.includes(kw));
        if (isAllowedPdfUrl(link.url, source) && matched) {
          if (!pdfCandidates.some((p) => p.url === link.url)) {
            pdfCandidates.push(link);
          }
        } else if (
          depth < (source.maxDepth || MAX_DEPTH) &&
          isAllowedHtmlUrl(link.url, source) &&
          matched &&
          !visited.has(link.url)
        ) {
          queue.push({ url: link.url, depth: depth + 1 });
        }
      }
    } catch (err) {
      console.warn(`HTML取得失敗: ${url} (${err.message})`);
    }
  }

  // 見つかったPDFを上限本数まで読み込む（画像PDFや5MB超は自動スキップ）
  let pdfLoaded = 0;
  for (const pdf of pdfCandidates) {
    if (pdfLoaded >= MAX_PDFS_PER_SOURCE || totalChars >= MAX_EXCERPT_CHARS) break;
    const res = await fetchPdfText(pdf.url, PER_PAGE_EXCERPT_CHARS);
    if (res.skipped) {
      console.log(`PDFスキップ: ${pdf.url} (${res.reason})`);
      skippedPdfs.push(`${pdf.text || pdf.url}: ${res.reason}`);
      continue;
    }
    const chunk = `[PDF ${res.pages}p] ${pdf.text} (${pdf.url})\n${res.text}`;
    excerpts.push(chunk);
    totalChars += chunk.length;
    pdfLoaded += 1;
    console.log(`PDF取得OK: ${pdf.url} (${res.pages}p / ${res.text.length}文字)`);
  }

  return {
    excerpt: excerpts.join("\n\n").slice(0, MAX_EXCERPT_CHARS),
    skippedPdfs,
  };
}

  while (queue.length > 0 && visited.size < (source.maxPages || MAX_PAGES_PER_SOURCE)) {
    const { url, depth } = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);

    try {
      const { html, text } = await fetchHtmlPage(url);
      if (totalChars < MAX_EXCERPT_CHARS) {
        const chunk = `[HTML depth=${depth}] ${url}\n${text}`;
        excerpts.push(chunk);
        totalChars += chunk.length;
      }

      const links = extractLinks(html, url);
      for (const link of links) {
        const matched = source.keywords.some((kw) => link.text.includes(kw));
        if (isAllowedPdfUrl(link.url, source) && matched) {
          if (!pdfCandidates.some((p) => p.url === link.url)) {
            pdfCandidates.push(link);
          }
        } else if (
          depth < (source.maxDepth || MAX_DEPTH) &&
          isAllowedHtmlUrl(link.url, source) &&
          matched &&
          !visited.has(link.url)
        ) {
          queue.push({ url: link.url, depth: depth + 1 });
        }
      }
    } catch (err) {
      console.warn(`HTML取得失敗: ${url} (${err.message})`);
    }
  }

  // 見つかったPDFを上限本数まで読み込む（画像PDFや5MB超は自動スキップ）
  let pdfLoaded = 0;
  for (const pdf of pdfCandidates) {
    if (pdfLoaded >= MAX_PDFS_PER_SOURCE || totalChars >= MAX_EXCERPT_CHARS) break;
    const res = await fetchPdfText(pdf.url, PER_PAGE_EXCERPT_CHARS);
    if (res.skipped) {
      console.log(`PDFスキップ: ${pdf.url} (${res.reason})`);
      skippedPdfs.push(`${pdf.text || pdf.url}: ${res.reason}`);
      continue;
    }
    const chunk = `[PDF ${res.pages}p] ${pdf.text} (${pdf.url})\n${res.text}`;
    excerpts.push(chunk);
    totalChars += chunk.length;
    pdfLoaded += 1;
    console.log(`PDF取得OK: ${pdf.url} (${res.pages}p / ${res.text.length}文字)`);
  }

  return {
    excerpt: excerpts.join("\n\n").slice(0, MAX_EXCERPT_CHARS),
    skippedPdfs,
  };
}

async function summarizeWithGemini(source, excerpt, skippedPdfs) {
  if (!API_KEY) {
    return {
      summary_note: "GEMINI_API_KEY 未設定のため要約をスキップしました。",
      key_figures: [],
      known_gaps: skippedPdfs.map((s) => `[PDFスキップ] ${s}`),
    };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${DIGEST_MODEL}:generateContent?key=${API_KEY}`;
  const userPrompt = `
対象ソース: ${source.title} (${source.url})
スキップされたPDF: ${skippedPdfs.length > 0 ? skippedPdfs.join(" / ") : "なし"}

以下の抜粋からJSONのみを出力してください。
キーは summary_note (string), key_figures (string[]), known_gaps (string[]) の3つ。

--- 抜粋 ---
${excerpt}
`.trim();

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: DIGEST_SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  return JSON.parse(raw);
}

async function main() {
  const now = new Date();
  const period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const submittedAt = now.toISOString().slice(0, 10);

  let existing = [];
  if (fs.existsSync(DIGEST_PATH)) {
    try {
      existing = JSON.parse(fs.readFileSync(DIGEST_PATH, "utf-8"));
      if (!Array.isArray(existing)) existing = [];
    } catch {
      existing = [];
    }
  }

  // 手動枠（manual: true または bill_id に manual を含むもの）はそのまま残す
  const manualEntries = existing.filter(
    (item) => item?.manual === true || String(item?.bill_id || "").includes("manual")
  );

  const results = [];
  for (const source of SOURCES) {
    console.log(`収集開始: ${source.id} (${source.url})`);
    const { excerpt, skippedPdfs } = await crawlSource(source);
    let summary = { summary_note: "", key_figures: [], known_gaps: [] };
    try {
      summary = await summarizeWithGemini(source, excerpt, skippedPdfs);
    } catch (err) {
      console.error(`要約失敗 (${source.id}): ${err.message}`);
      summary.summary_note = `要約処理エラー: ${err.message}`;
      summary.known_gaps = skippedPdfs.map((s) => `[PDFスキップ] ${s}`);
    }

    results.push({
      bill_id: `${now.getFullYear()}-${source.id}`,
      bill_title: source.title,
      source_agency: source.agency,
      source_url: source.url,
      reference_period: period,
      submitted_at: submittedAt,
      status: "審議中",
      manual: false,
      summary_note: summary.summary_note || "",
      key_figures: Array.isArray(summary.key_figures) ? summary.key_figures : [],
      known_gaps: Array.isArray(summary.known_gaps) ? summary.known_gaps : [],
    });
  }

  const output = [...results, ...manualEntries];
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DIGEST_PATH, JSON.stringify(output, null, 2) + "\n", "utf-8");
  console.log(`完了: ${DIGEST_PATH} (${output.length}件)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
