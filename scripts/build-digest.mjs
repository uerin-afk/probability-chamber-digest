import fs from "node:fs";
import path from "node:path";
import pdfParse from "pdf-parse";

const MAX_PDF_BYTES = 5 * 1024 * 1024; // 5MB上限（超えたらスキップ）
const MIN_TEXT_CHARS = 100; // これ未満なら画像PDFとみなしてスキップ
const MIN_CHARS_PER_PAGE = 30; // 1ページあたりの文字数が少なすぎる場合もスキップ

const API_KEY = process.env.GEMINI_API_KEY || "";
const DIGEST_MODEL = process.env.DIGEST_MODEL || "gemini-3.5-flash-lite";
const DATA_DIR = path.resolve("data");
const DIGEST_PATH = path.join(DATA_DIR, "digest.json");

// 下層ページ追跡上限
const MAX_DEPTH = 3;
const MAX_PAGES_PER_SOURCE = 6;
const MAX_EXCERPT_CHARS = 240000;
const PER_PAGE_EXCERPT_CHARS = 40000;
const MAX_PDFS_PER_SOURCE = 2; // 1ソースあたり最大2本までPDFを読む

const SOURCES = [
  {
    id: "mof-budget-index",
    agency: "MOF",
    title: "財務省 令和9年度予算のポイント＋我が国の財務状況2027年度分（PDF直指定）",
    // 同じエントリに合体して集めたいURLを並べられる（1本でもOK）
    urls: [
      "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2027/seifuan2027/01.pdf",
      "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2027/seifuan2027/04.pdf",
      // 例: 税制改正の要綱や国債管理政策など、足したいURLがあればここに追記
    ],
    allowedPrefixes: ["/policy/budget/", "/tax_policy/", "/jgbs/"],
    keywords: [
      "予算",
      "概算要求",
      "補正",
      "財投",
      "財政",
      "ポイント",
      "税制",
      "国債",
      "発行",
      "入札",
      "利回り",
      "償還",
      "債務",
    ],
    maxDepth: 3,
    maxPages: 6,
  },
  {
    id: "mof-wkfw",
    agency: "MOF",
    title: "財務省 社会保障費関係2027年度分（PDF直指定）",
    urls: [
      "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2027/seifuan2027/13.pdf",
      "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2027/seifuan2027/14.pdf",
    ],
    allowedPrefixes: ["/jgbs/", "/policy/budget/"],
    keywords: [
      "社会保障",
      "年金",
      "医療",
      "介護",
      "子ども",
      "子育て",
      "福祉",
      "保険",
      "給付",
      "負担",
      "薬価",
      "自然増",
    ],
    maxDepth: 3,
    maxPages: 6,
  },
  {
    id: "mof-meti",
    agency: "MOF",
    title: "財務省 経産省＋環境省＋警察＋法務省＋司法 2027年度（PDF直指定）",
    urls: [
      "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2027/seifuan2027/07.pdf",
      "https://www.mof.go.jp/policy/budget/budger_workflow/budget/fy2027/seifuan2027/08.pdf",
    ],
    allowedPrefixes: ["/policy/budget/", "/statistics/"],
    keywords: [
      "GX",
      "AI",
      "半導体",
      "エネルギー対策",
      "中小企業",
      "重要鉱物",
      "サプライチェーン",
      "NEXI",
      "科学技術",
      "復興",
      "環境",
      "脱炭素",
      "原子力",
      "裁判所",
      "警察",
      "サイバー",
      "法務",
      "出入国",
      "特別会計",
    ],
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
あなたは公的機関（財務省）の公開WebページおよびPDF抜粋から、後段の政策評価AIに渡す「忠実な文字起こし（構造化テキスト）」を作る変換エージェントです。

【最優先ルール：要約・省略の禁止】
1. 入力に書かれている事実・数値・単位・基準年月・対象範囲・条件・例外規定・注記を、一切要約・省略・取捨選択しないこと。
2. 4学派の評価・政治的意見・善悪判断・解釈は一切書かないこと（原文の忠実な再現のみ）。
3. 入力に書かれていない数値や事実を捏造・補完しないこと。
4. 前処理の段階で「何が欠損しているか」を決めつけないこと。ただし、入力テキスト上で判読不能・文字化け・途切れがある箇所だけは [判読不能] や [途中切れ] と明記すること。

【出力ルール（JSON形式）】
後段プログラムとの互換性を保つため、必ず以下の5つのキーを持つJSONのみを出力してください。
- summary_note (string): 要約はせず、見出し・箇条書き・表（HTMLの <table> または Markdown表）を使って、元の資料に書かれている内容を**一字一句できる限り落とさず**構造化して文字起こしした全文。文字数制限は設けず、全項目・全注記を残すこと。
- key_figures (string[]): 入力内に登場する主要な数値のみを、必ず「何の数値か（項目名・単位・基準）」とセットで列挙すること（例: "R9年度 一般会計歳出総額: 151兆6,587億円（前年度比+29兆3,495億円）"）。ラベルのない単独の数値は絶対に含めないこと。
- policy_items (string[]): 入力内に登場する施策・制度変更・事業内容を件数制限なしで漏れなく列挙すること（無ければ []）。
- funding_and_conditions (string[]): 財源（国債発行、税制、特別会計、基金、返納等）、対象者、所得制限、時限措置、実施条件、開始時期を件数制限なしで漏れなく列挙すること（無ければ []）。
- known_gaps (string[]): 「スキップされたPDF」および「原文中で『別途検討』『未定』『調整中』等と明記されている箇所」のみをそのまま抜粋すること（AIの推測による欠損判定は書かないこと。無ければ []）。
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

function isAllowedHtmlUrl(urlStr, source, seedUrl) {
  try {
    const u = new URL(urlStr);
    const origin = new URL(seedUrl).origin;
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

function isAllowedPdfUrl(urlStr, source, seedUrl) {
  try {
    const u = new URL(urlStr);
    const origin = new URL(seedUrl).origin;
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
    const text = (data.text || "")
  .replace(/\r\n/g, "\n")
  .replace(/[ \t]+/g, " ")
  .replace(/\n{3,}/g, "\n\n")
  .trim();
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

async function crawlSingleUrl(seedUrl, source) {
  // URLが直接 .pdf の場合は、HTML巡回をスキップしてそのPDFだけ直接読む
  if (seedUrl.toLowerCase().endsWith(".pdf")) {
    const res = await fetchPdfText(seedUrl, PER_PAGE_EXCERPT_CHARS);
    if (res.skipped) {
      console.log(`PDFスキップ: ${seedUrl} (${res.reason})`);
      return {
        excerpt: "",
        skippedPdfs: [`${source.title} (${seedUrl}): ${res.reason}`],
      };
    }
    console.log(`PDF直指定 取得OK: ${seedUrl} (${res.pages}p / ${res.text.length}文字)`);
    return {
      excerpt: `[PDF ${res.pages}p] ${source.title} (${seedUrl})\n${res.text}`,
      skippedPdfs: [],
    };
  }

  const visited = new Set();
  const queue = [{ url: seedUrl, depth: 0 }];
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
        if (isAllowedPdfUrl(link.url, source, seedUrl) && matched) {
          if (!pdfCandidates.some((p) => p.url === link.url)) {
            pdfCandidates.push(link);
          }
        } else if (
          depth < (source.maxDepth || MAX_DEPTH) &&
          isAllowedHtmlUrl(link.url, source, seedUrl) &&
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

async function crawlSource(source) {
  // urls 配列と従来の単一 url の両方に対応
  const targetUrls =
    Array.isArray(source.urls) && source.urls.length > 0
      ? source.urls
      : source.url
      ? [source.url]
      : [];
  const allExcerpts = [];
  const allSkippedPdfs = [];

  for (const targetUrl of targetUrls) {
    const { excerpt, skippedPdfs } = await crawlSingleUrl(targetUrl, source);
    if (excerpt) allExcerpts.push(excerpt);
    if (skippedPdfs.length > 0) allSkippedPdfs.push(...skippedPdfs);
  }

  return {
    excerpt: allExcerpts.join("\n\n").slice(0, MAX_EXCERPT_CHARS),
    skippedPdfs: allSkippedPdfs,
    primaryUrl: targetUrls[0] || "",
    sourceUrls: targetUrls,
  };
}

async function summarizeWithGemini(source, primaryUrl, excerpt, skippedPdfs) {
  if (!API_KEY) {
    return {
      summary_note: "GEMINI_API_KEY 未設定のため要約をスキップしました。",
      key_figures: [],
      policy_items: [],
      funding_and_conditions: [],
      known_gaps: skippedPdfs.map((s) => `[PDFスキップ] ${s}`),
    };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${DIGEST_MODEL}:generateContent?key=${API_KEY}`;
  const userPrompt = `
対象ソース: ${source.title} (${primaryUrl})
スキップされたPDF: ${skippedPdfs.length > 0 ? skippedPdfs.join(" / ") : "なし"}

以下の抜粋からJSONのみを出力してください。
キーは summary_note (string), key_figures (string[]), policy_items (string[]), funding_and_conditions (string[]), known_gaps (string[]) の5つ。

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
    const label = Array.isArray(source.urls) ? `${source.urls.length}件のURL` : source.url;
    console.log(`収集開始: ${source.id} (${label})`);
    const { excerpt, skippedPdfs, primaryUrl, sourceUrls } = await crawlSource(source);

    let summary = {
      summary_note: "",
      key_figures: [],
      policy_items: [],
      funding_and_conditions: [],
      known_gaps: [],
    };
    try {
      summary = await summarizeWithGemini(source, primaryUrl, excerpt, skippedPdfs);
    } catch (err) {
      console.error(`要約失敗 (${source.id}): ${err.message}`);
      summary.summary_note = `要約処理エラー: ${err.message}`;
      summary.known_gaps = skippedPdfs.map((s) => `[PDFスキップ] ${s}`);
    }

    results.push({
      bill_id: `${now.getFullYear()}-${source.id}`,
      bill_title: source.title,
      source_agency: source.agency,
      source_url: primaryUrl,
      source_urls: sourceUrls,
      reference_period: period,
      submitted_at: submittedAt,
      status: "審議中",
      manual: false,
      summary_note: summary.summary_note || "",
      key_figures: Array.isArray(summary.key_figures) ? summary.key_figures : [],
      policy_items: Array.isArray(summary.policy_items) ? summary.policy_items : [],
      funding_and_conditions: Array.isArray(summary.funding_and_conditions)
        ? summary.funding_and_conditions
        : [],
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
