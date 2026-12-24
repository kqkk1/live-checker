'use strict';
/**
 * アイマスチケットチェッカー（新構成版）
 *
 * 公式サイトの新着記事 → Gemini で抽出 → Notion の4つのDBに反映 → events.json を生成
 *
 *   ライブ DB      … ライブの基本情報（手で直した値は上書きしない。「ロック」で完全に保護）
 *   受付枠 DB      … 先行・一般・リセールなどの履歴（1行 = 1つの受付枠）
 *   公演日程 DB    … Day ごとの日時と出演者
 *   取得ログ DB    … 処理した記事URLの記録（「再処理」にチェックで再判定）
 *
 * 実行オプション
 *   node index.js              通常実行
 *   node index.js --dry        Notion に書き込まない（events.json も作らない）
 *   node index.js --max=3      新しい記事を最大3件だけ処理する（試運転用）
 *   node index.js --sync-only  公式サイト・AIを使わず、Notionの今の内容から events.json だけ作り直す
 */
const { Client } = require('@notionhq/client');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const merch = require('./merch.js');
const penlightCheck = require('./penlight-check.js');

const DRY = process.argv.includes('--dry');
const SYNC_ONLY = process.argv.includes('--sync-only');   // 公式サイト・AIを使わず、Notionから events.json だけ作り直す
const MAX = Number((process.argv.find(a => a.startsWith('--max=')) || '').slice(6)) || Infinity;
const ENV = {
  live: process.env.NOTION_DB_ID,
  slot: process.env.NOTION_SLOT_DB_ID,
  sched: process.env.NOTION_SCHEDULE_DB_ID,
  log: process.env.NOTION_LOG_DB_ID,
  merch: process.env.NOTION_MERCH_DB_ID,   // 任意。未設定なら、物販情報の機能は動かない
};
const notion = new Client({ auth: process.env.NOTION_API_KEY });
// （任意）新しい受付枠ができたら、申込記録の行を自動で作る。NOTION_APPLICATION_DB_ID と APPLICANTS が両方あるときだけ有効
let appRows = null;
try { appRows = require('./applications.js').create({ notion, appDbId: process.env.NOTION_APPLICATION_DB_ID, applicants: process.env.APPLICANTS, dryRun: DRY }); }
catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
const warns = [];
const warn = m => { warns.push(m); console.log(` ├─ ⚠️ ${m}`); };

/* =====================================================================
 * 共通ユーティリティ
 * ===================================================================== */
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(fn) {   // 呼び出し間隔の確保と、429 / 5xx の自動リトライ
  for (let i = 0; i < 5; i++) {
    try { const r = await fn(); await sleep(Number(process.env.API_GAP_MS ?? 350)); return r; }
    catch (e) {
      if ((e.status === 429 || e.status >= 500 || e.code === 'rate_limited') && i < 4) { await sleep((i + 1) * 3000); continue; }
      throw e;
    }
  }
}
async function queryAll(dbId) {
  const out = []; let cursor;
  do {
    const r = await api(() => notion.databases.query({ database_id: dbId, start_cursor: cursor, page_size: 100 }));
    out.push(...r.results); cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return out;
}
const plain = (arr = []) => arr.map(t => t.plain_text).join('').trim();
const propText = p => !p ? '' : p.type === 'title' ? plain(p.title) : p.type === 'rich_text' ? plain(p.rich_text)
  : p.type === 'select' ? (p.select?.name || '') : p.type === 'url' ? (p.url || '') : '';
const rt = s => s ? [{ type: 'text', text: { content: String(s).slice(0, 1900) } }] : [];
const norm = s => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const isValidDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d);
const uniq = a => Array.from(new Set(a));

// 'YYYY-MM-DDTHH:mm' / 'YYYY-MM-DD HH:mm' → Notion 用（日本時間 +09:00）。日付のみはそのまま
function toNotionDate(d) {
  if (!d || typeof d !== 'string') return '';
  const s = d.trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return `${s}:00+09:00`;
  return s;
}
function sameDate(a, b) {
  if (!a || !b) return a === b;
  const ta = Date.parse(a), tb = Date.parse(b);
  return (!isNaN(ta) && !isNaN(tb)) ? ta === tb : a === b;
}

/** プロパティの種類に応じて、書き込み用の値を作る（存在しない列は黙ってスキップ） */
function put(meta, props, name, v) {
  const p = meta.properties[name];
  if (!p || v === undefined) return false;
  switch (p.type) {
    case 'title': props[name] = { title: rt(v) }; break;
    case 'rich_text': props[name] = { rich_text: rt(v) }; break;
    case 'select': props[name] = { select: v ? { name: v } : null }; break;
    case 'multi_select': props[name] = { multi_select: (v || []).map(n => ({ name: n })) }; break;
    case 'url': props[name] = { url: v || null }; break;
    case 'checkbox': props[name] = { checkbox: !!v }; break;
    case 'number': props[name] = { number: v ?? null }; break;
    case 'date': props[name] = { date: v ? (typeof v === 'string' ? { start: v } : v) : null }; break;
    case 'relation': props[name] = { relation: (Array.isArray(v) ? v : [v]).filter(Boolean).map(id => ({ id })) }; break;
    default: return false;
  }
  return true;
}
const titleName = meta => Object.entries(meta.properties).find(([, v]) => v.type === 'title')[0];
const titleOf = (page, meta) => propText(page.properties[titleName(meta)]);
const dateStart = (page, name) => { const p = page.properties[name]; return p?.type === 'date' ? (p.date?.start || '') : ''; };
const dateEnd = (page, name) => { const p = page.properties[name]; return p?.type === 'date' ? (p.date?.end || '') : ''; };
// チェックボックス列のほか、CSV取り込みで「テキスト」「セレクト」のままの列でも、「入力あり」をオンとみなす
const OFF_WORDS = ['', 'false', '0', 'no', 'off', 'いいえ', 'なし', '×', '未'];
const isOn = p => !p ? false : p.type === 'checkbox' ? !!p.checkbox
  : ['rich_text', 'select', 'title'].includes(p.type) ? !OFF_WORDS.includes(norm(propText(p))) : false;
const isLocked = page => isOn(page.properties['ロック']);

// CSV取り込みで「テキスト」のまま残っている列と、リレーション列の両方に対応する
function relName(meta, base) {
  if (meta.properties[base]?.type === 'relation') return base;
  if (meta.properties[base + 'リンク']?.type === 'relation') return base + 'リンク';
  return null;
}
const relIds = (page, name) => (name ? (page.properties[name]?.relation || []).map(r => r.id) : []);

/* =====================================================================
 * 更新日時（meta.json）と、Discord への通知
 *   meta.json … Pages が「データ更新: 〇/〇 〇:〇〇」を表示するために読む。警告の内容のハッシュも持ち、同じ警告を毎回通知しないようにする
 *   通知      … 環境変数 DISCORD_WEBHOOK_URL があるときだけ。実行の失敗は、GitHub Actions 側（cron.yml）が通知する
 * ===================================================================== */
const META_PATH = path.join(__dirname, 'meta.json');
const readMeta = () => { try { return JSON.parse(fs.readFileSync(META_PATH, 'utf8')); } catch (e) { return {}; } };
async function notify(text) {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url || DRY) return;
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text.slice(0, 1900) }) });
    if (!res.ok) console.log(` ├─ ⚠️ 通知の送信に失敗しました (HTTP ${res.status})`);
  } catch (e) { console.log(` ├─ ⚠️ 通知の送信に失敗しました: ${e.message}`); }
}
const news = [];   // この実行で見つかった新着（新しいライブ・受付枠・日程の変更）。最後にまとめて通知する
const fmtJ = iso => { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return iso; const t = iso.includes('T');
  return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short', ...(t ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}) }); };
function newsMessage() {
  let body = '', shown = 0;
  for (const n of news) { const line = `${n}\n`; if (body.length + line.length > 1700) break; body += line; shown++; }
  return `🆕 新着情報（${news.length}件）\n${body}${shown < news.length ? `…ほか${news.length - shown}件` : ''}`;
}
function warnMessage() {
  const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
  let body = '', shown = 0;
  for (const w of warns) { const line = `・${w}\n`; if (body.length + line.length > 1500) break; body += line; shown++; }
  return `📝 アイマスチケットチェッカーから確認のお願い（${warns.length}件）\n${body}${shown < warns.length ? `…ほか${warns.length - shown}件\n` : ''}${runUrl ? `ログ: ${runUrl}` : ''}`;
}

/* =====================================================================
 * Notion への書き込み（--dry のときは何も書かない）
 * ===================================================================== */
let dryN = 0;
const W = {
  async create(params) {
    if (DRY) { console.log(' │ [DRY] ページ作成'); return { id: `dry-${++dryN}`, properties: {}, icon: params.icon || null, __dry: true }; }
    return api(() => notion.pages.create(params));
  },
  async update(params) {
    if (DRY) { console.log(' │ [DRY] ページ更新'); return null; }
    return api(() => notion.pages.update(params));
  },
  async del(id) { if (DRY) return; return api(() => notion.blocks.delete({ block_id: id })); },
  async append(id, children) { if (DRY) return; return api(() => notion.blocks.children.append({ block_id: id, children })); },
};

/* =====================================================================
 * 表記の整形（以前のものをそのまま引き継ぎ）
 * ===================================================================== */
const WAIT_SCALE = Number(process.env.AI_WAIT_SCALE ?? 1);   // 待ち時間の倍率（テストでは 0）
let lastApiError = null;   // 直前の、やり直しても通らないエラー（HTTP番号と本文）。考える量の指定に対応していないモデルの見分けに使う
async function fetchWithRetry(url, options, maxRetries = 4, waitUnit = 30000) {
  lastApiError = null;
  for (let i = 0; i < maxRetries; i++) {
    const last = i === maxRetries - 1;
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      if (res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) {
        if (res.status === 429) {   // 待っても通らない429は、すぐ次のモデルへ
          const body = await res.text().catch(() => '');
          if (/"limit"\s*:\s*0\b|limit: 0\b/.test(body)) { console.log(' ├─ ⚠️ このモデルは、いまのAPIキーでは使えません（無料枠の上限が0）'); return null; }
          if (/PerDay|per day/i.test(body)) { console.log(' ├─ ⚠️ このモデルの、今日の無料枠を使い切りました（日本時間の夕方にリセット）'); return null; }
        }
        const waitTime = (i + 1) * waitUnit * WAIT_SCALE;
        console.log(` ├─ ⚠️ API制限/混雑(${res.status})。${last ? '' : `${Math.round(waitTime / 1000)}秒待機して再試行します`}...(${i + 1}/${maxRetries})`);
        if (!last) await sleep(waitTime);
        continue;
      }
      const errText = String(await res.text().catch(() => ''));
      lastApiError = { status: res.status, body: errText };
      console.log(` ├─ ❌ APIエラー発生 (HTTP ${res.status}): ${errText.slice(0, 300)}`);
      return null;
    } catch (err) {
      console.log(` ├─ ⚠️ 通信エラー: ${err.message}。${last ? '' : '再試行します'}...(${i + 1}/${maxRetries})`);
      if (!last) await sleep(15000 * WAIT_SCALE);
    }
  }
  console.log(` ├─ ❌ このモデルでは、リトライ上限（${maxRetries}回）に到達しました`);
  return null;
}

/* =====================================================================
 * AI（Gemini）の呼び出し
 *   ・1つ目のモデルが混雑・障害のときは、代替モデルに切り替えて同じ依頼をやり直す。
 *     代替は、同等以上の性能のモデルだけ（軽量モデルは使わない）。順番は環境変数 GEMINI_MODELS（カンマ区切り）で変えられる
 *   ・応答が空・ブロック・JSONとして読めないときも、次のモデルで試す
 *   ・全モデルが連続で通信に失敗したら（Google側の障害）、その実行ではAIを呼ぶのをやめ、残りは次回に回す
 *   ・取れなかった記事と、代替モデルで解析した記事は aiReport に残し、最後にまとめて通知する（前回と同じ内容なら通知しない）
 * ===================================================================== */
const GEMINI_PRIMARY = (process.env.GEMINI_PRIMARY || 'gemini-flash-latest').trim();
const GEMINI_MODELS_ENV = (process.env.GEMINI_MODELS || '').split(',').map(x => x.trim()).filter(Boolean);   // 指定すると、この順番だけを使う（自動選びをしない）
const GEMINI_STATIC_FALLBACK = ['gemini-pro-latest'];
/** 使えるモデルの一覧（ListModels）から、代替モデルを選ぶ。Proの新しいもの2つ → Flashの新しいもの1つ。軽量(lite)・画像・音声などは除く。名前が変わっても、廃止されても、自動で追いつく */
function pickFallbacks(list, primary) {
  const names = [...new Set((list || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => String(m.name || '').replace(/^models\//, ''))
    .filter(n => /^gemini-/.test(n) && n !== primary && !/lite|image|tts|live|embed|audio|robot|computer|vision|customtools|-exp/.test(n)))];
  const ver = n => { const m = n.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
  const rank = arr => arr.sort((a, b) => (/-latest$/.test(b) - /-latest$/.test(a)) || ver(b) - ver(a) || (/preview/.test(a) - /preview/.test(b)));
  return [...rank(names.filter(n => /-pro/.test(n))).slice(0, 2), ...rank(names.filter(n => /-flash/.test(n))).slice(0, 1)];
}
let _fallbacks = null;
async function geminiFallbacks() {
  if (process.env.GEMINI_FALLBACK !== 'on' && !GEMINI_MODELS_ENV.length) return [];   // 初期設定: 代替モデルは使わない（'on' にすると、1つ目が失敗したときだけ使う）
  if (GEMINI_MODELS_ENV.length) return GEMINI_MODELS_ENV.filter(n => n !== GEMINI_PRIMARY);
  if (_fallbacks) return _fallbacks;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${process.env.GEMINI_API_KEY}`);
    const j = r.ok ? await r.json() : null;
    const picked = j ? pickFallbacks(j.models, GEMINI_PRIMARY) : [];
    _fallbacks = picked.length ? picked : GEMINI_STATIC_FALLBACK;
    console.log(` ├─ 🔎 代替モデルの候補: ${_fallbacks.join(' → ')}`);
  } catch (e) { _fallbacks = GEMINI_STATIC_FALLBACK; }
  return _fallbacks;
}
const AI_DOWN_LIMIT = 2;
let aiDownStreak = 0;
const aiReport = [];   // 通知用の行
const aiState = { failed: [], fallback: [], deferred: [], ok: 0 };
/* 考える量（thinkingLevel）
 *   ・Gemini 3 以降のモデルは、回答の前に「考える」。考えた分も出力の上限（maxOutputTokens）に含まれるため、考えすぎると回答が途中で切れる
 *   ・初期設定は medium（中くらい）。環境変数 GEMINI_THINKING で minimal / low / medium / high に変えられる。auto にすると指定しない（モデルの初期設定のまま）
 *   ・指定に対応していないモデルでは、指定なしでやり直す */
const AI_THINKING = String(process.env.GEMINI_THINKING ?? 'medium').trim().toLowerCase();
const noThinkingModels = new Set();   // 考える量の指定に対応していなかったモデル（この実行のあいだは、指定なしで送る）
function withThinking(body, model) {
  if (!/^(minimal|low|medium|high)$/.test(AI_THINKING) || noThinkingModels.has(model)) return body;
  const gc = body.generationConfig || {};
  if (gc.thinkingConfig) return body;   // 依頼側で指定済みなら、そのまま
  return { ...body, generationConfig: { ...gc, thinkingConfig: { thinkingLevel: AI_THINKING } } };
}
const FINISH_JA = { STOP: '正常に終了', MAX_TOKENS: '出力の上限に到達（回答が途中で切れています）', SAFETY: '安全フィルターで停止', RECITATION: '引用の制限で停止', PROHIBITED_CONTENT: '禁止された内容として停止', BLOCKLIST: '禁止語で停止', OTHER: 'その他の理由で停止' };
/** 応答の使用量と終了理由を、ログ用の短い文にする（例: 考えた量 2,345 ／ 回答 1,234トークン（上限 16,384）・出力の上限に到達） */
function aiUsage(j, sent, withReason = true) {
  const u = j?.usageMetadata || {}, fr = j?.candidates?.[0]?.finishReason || '';
  const n = x => Number(x || 0).toLocaleString('en-US');
  const cap = sent?.generationConfig?.maxOutputTokens;
  return `考えた量 ${n(u.thoughtsTokenCount)} ／ 回答 ${n(u.candidatesTokenCount)}トークン${cap ? `（上限 ${n(cap)}）` : ''}${withReason && fr ? `・${FINISH_JA[fr] || fr}` : ''}`;
}
async function geminiJson(body, check = d => !!d) {
  if (aiDownStreak >= AI_DOWN_LIMIT) return null;
  let responded = false;
  const models = [GEMINI_PRIMARY];
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    if (i > 0) console.log(` ├─ 🔁 代替モデル「${model}」で、同じ依頼をやり直します`);
    const send = b => fetchWithRetry(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }, i === 0 ? 3 : 2, i === 0 ? 20000 : 15000);
    let sent = withThinking(body, model);
    let res = await send(sent);
    if (!res && sent !== body && lastApiError && lastApiError.status === 400 && /thinking/i.test(lastApiError.body)) {
      noThinkingModels.add(model);
      console.log(' ├─ ↩️ このモデルは「考える量」の指定に対応していないため、指定なしでやり直します');
      sent = body;
      res = await send(sent);
    }
    let data = null, j = null;
    if (res) {
      responded = true;
      try { j = await res.json(); } catch (e) { console.log(' ├─ ⚠️ AIの応答を読めませんでした'); }
      const parts = j?.candidates?.[0]?.content?.parts || [];
      const raw = parts.filter(p => p && !p.thought && typeof p.text === 'string').map(p => p.text).join('');   // 考えた内容（thought）は除き、回答の部分だけをつなげる
      if (j && !raw) console.log(` ├─ ⚠️ AIの応答が空です（${aiUsage(j, sent)}${j.promptFeedback ? ` ／ ${JSON.stringify(j.promptFeedback)}` : ''}）`);
      if (raw) {
        try { const m = raw.match(/\{[\s\S]*\}/); data = JSON.parse(m ? m[0] : raw); } catch (e) { console.log(` ├─ ⚠️ JSONの解析に失敗しました（${aiUsage(j, sent)}・回答 ${raw.length.toLocaleString('en-US')}字）`); }
        if (data && !check(data)) { console.log(' ├─ ⚠️ AIの応答が、期待した形ではありませんでした'); data = null; }
      }
    }
    if (data) { console.log(` ├─ 🧠 AIの使用量: ${aiUsage(j, sent, false)}`); aiDownStreak = 0; aiState.ok++; return { data, model, fallback: i > 0 }; }
    if (i === 0) models.push(...await geminiFallbacks());   // 1つ目で取れなかったときに、はじめて代替モデルを選ぶ
  }
  aiDownStreak = responded ? 0 : aiDownStreak + 1;   // 1度でも応答があれば、障害ではなく内容の問題
  return null;
}
function aiMessage() {
  const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
  return `🤖 AI解析のお知らせ\n${aiReport.join('\n').slice(0, 1600)}${runUrl ? `\nログ: ${runUrl}` : ''}`;
}
function buildAiReport() {
  aiReport.length = 0;
  if (aiState.failed.length) aiReport.push(`⚠️ 取得できなかった記事 ${aiState.failed.length}件（AIが混雑中。次回の実行で自動的にやり直します）`, ...aiState.failed.map(f => `・${f.title || f.url}\n  ${f.url}`));
  if (aiState.deferred.length) aiReport.push(`⏳ 混雑のため見送った記事 ${aiState.deferred.length}件（次回に回します）`, ...aiState.deferred.map(f => `・${f.title || f.url}`));
  if (aiState.fallback.length) aiReport.push(`🔁 代替モデルで解析した記事 ${aiState.fallback.length}件（念のため内容をご確認ください）`, ...aiState.fallback.map(f => `・${f.title || f.url}（${f.model}）`));
  return aiReport;
}

function enforceShortName(shortName, fullName) {
  let target = (shortName && shortName.trim() !== '') ? shortName.trim() : fullName;
  target = target
    .replace(/PROJECT IM@S\s*/gi, '').replace(/vα-liv/gi, 'ヴイアラ').replace(/THE IDOLM@STER\s*/gi, '')
    .replace(/アイドルマスター\s*/g, '').replace(/CINDERELLA GIRLS/gi, 'デレ').replace(/シンデレラガールズ/g, 'デレ')
    .replace(/MILLION LIVE!/gi, 'ミリオン').replace(/ミリオンライブ！?/g, 'ミリオン').replace(/SHINY COLORS/gi, 'シャニ')
    .replace(/シャイニーカラーズ/g, 'シャニ').replace(/学園アイドルマスター/g, '学マス').replace(/Anniversary/gi, '周年')
    .replace(/Memorial/gi, '').replace(/Orchestra Concert/gi, 'オケコン').replace(/\s+/g, ' ').trim();
  return target.replace(/(\d+(?:st|nd|rd|th))\s*PM\s*/gi, '$1');
}
function selectEventEmoji(ev, fullOfficialName) {
  const valid = ['🎤', '✨', '🎻', '🤝', '🎪'];
  if (ev.icon_emoji && valid.includes(ev.icon_emoji.trim())) return ev.icon_emoji.trim();
  const t = `${fullOfficialName} ${ev.short_name || ''}`;
  if (/オーケストラ|オケコン|Orchestra|音楽祭/i.test(t)) return '🎻';
  if (/xR|MR|vα-liv|ヴイアラ|Streaming/i.test(t)) return '✨';
  if ((/PRODUCER MEETING|プロミ|ファンミ|トーク|挨拶/i.test(t)) && !/LIVE/i.test(t)) return '🤝';
  return '🎤';
}
function normalizeBrands(brandsArray, fullOfficialName) {
  const set = new Set();
  const add = str => {
    if (/765|ALLSTARS|AS/i.test(str)) set.add('765AS');
    if (/デレ|CINDERELLA|シンデレラ/i.test(str)) set.add('デレマス');
    if (/ミリ|MILLION/i.test(str)) set.add('ミリオン');
    if (/シャニ|SHINY/i.test(str)) set.add('シャニマス');
    if (/SideM|サイドエム/i.test(str)) set.add('SideM');
    if (/学マス|学園/i.test(str)) set.add('学マス');
    if (/ヴイアラ|vα-liv/i.test(str)) set.add('ヴイアラ');
    if (/876|ディアリースターズ/i.test(str)) set.add('876');
  };
  (Array.isArray(brandsArray) ? brandsArray : []).forEach(b => add(String(b)));
  if (set.size === 0 && fullOfficialName) add(fullOfficialName);
  return Array.from(set);
}
/** XR形式のライブか。ライブDBの「XR」チェックがオン、または名称に「xR」「XR」が入っている */
const XR_RE = /(?<![A-Za-z])x\s?r(?![A-Za-z])|ＸＲ|ｘｒ/i;
const isXRLive = (page, title, slotNames = []) => isOn(page.properties['XR']) || XR_RE.test(`${title || ''} ${propText(page.properties['正式名称'])} ${slotNames.join(' ')}`);   // チケット名（受付枠の名前）に「xR」とあれば、それも根拠にする
const isSpecialColorEvent = (ev, full) => ev.is_special_color === true || /REFRAC7IONS|リフラクションズ/i.test(`${full || ''} ${ev.short_name || ''}`);
function cleanCastList(arr) {
  if (!Array.isArray(arr)) return [];
  // 「＝」と「=」、「Ⅱ」と「II」のような書き方の違いだけの名前は、同じ人として1つにまとめる（先に出てきた書き方を残す）
  const seen = new Set(), out = [];
  for (const n of arr.map(n => String(n).replace(/（.*?）|\(.*?\)/g, '').replace(/\s+/g, '').trim()).filter(Boolean)) {
    const k = norm(n); if (seen.has(k)) continue; seen.add(k); out.push(n);
  }
  return out;
}
/**
 * 物販・パンフレットのお知らせかどうか。こうした記事の名前は、出演者として登録しない
 *   - パンフの内容紹介（対談や企画ページに載る人）を、AIが出演者と読み違えるため
 *   - 見出しに「出演」「キャスト」がある記事（追加出演と物販をまとめたお知らせなど）は、これまで通り登録する
 *   - 見出しがないとき（「再処理」でURLを直接読むとき）は、本文の先頭で判断する
 */
function isMerchArticle(article) {
  const head = article?.title || String(article?.text || '').slice(0, 200);
  return /物販|パンフ/.test(head) && !/出演|キャスト/.test(head);
}
/**
 * AIが返した出演者名を、記事の本文と照らし合わせる。本文に書かれていない名前は登録しない
 *   - AIの読み違い・書き間違い（「東雲庄一郎」「山下一輝」など）が、出演者に紛れ込まないようにするため
 *   - 全角半角・カタカナ/ひらがな・空白の違いは無視して探す（「アスラン＝BBII世」は「アスラン＝BBⅡ世」と同じ扱い）
 *   - 本文が取れていないとき（テスト・手動実行など）は、そのまま通す
 */
function groundCast(cast, articleText) {
  if (!articleText) return { keep: cast, dropped: [] };
  const body = penlightCheck.normalizeText(articleText);
  const has = n => body.includes(penlightCheck.normalizeText(n));
  const keep = [], dropped = [];
  for (const n of cast) (has(n) || (n.includes('・') && n.split('・').every(x => x && has(x))) ? keep : dropped).push(n);
  return { keep, dropped };
}
/**
 * ペンライトのカラー対応がない外部ゲスト（アイマス外からの出演者）。ペンライト設定URL（auto_cast）からだけ外す。
 * 出演者の表示（castNames）は変えない。追加したいときは、次のどちらか
 *   ・この一覧に名前を足す（全イベント共通）
 *   ・公演日程DBに「ペンライト対象外」（テキスト・名前をカンマ区切り）の列を作り、その公演の行に名前を入れる（コード変更なし）
 */
const NON_PENLIGHT_GUESTS = ['姫乃みえる', '真未夢メエ', '和央パリン', '凛堂たいむ', '凜堂たいむ'];
const nkey = s => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
function penlightCast(castArray, extra = '') {
  const ex = new Set([...NON_PENLIGHT_GUESTS, ...String(extra || '').split(/[,、，\n]/)].map(nkey).filter(Boolean));
  return cleanCastList(castArray).filter(n => !ex.has(nkey(n)));
}
/**
 * ペンライト設定のURL
 *   ref（{ live: ライブのページID, show: 公演日程のページID }）を渡すと、URLに live と show を付ける。
 *   拡張機能（v4.7.1〜）は、これを見て events.json から出演者全員の名前を読む（人数が多くてもURLが長くならない）。
 *   公演はページIDで指すので、同じ日に昼・夜の公演があっても、名前の付け方に関係なく取り違えない。
 *   auto_cast（名前の一覧）も、古い版の拡張機能のために入るだけ入れる。
 *   Notion のリンクは2000文字までなので、URL全体を1900文字以内にする（auto_cast が途中までになることがある）
 */
function buildPenlightUrl(castArray, isSpecial = false, ref = null) {
  const base = 'https://penlight-supporter.onrender.com/setlist';
  const cast = cleanCastList(castArray);
  const params = [];
  if (ref && ref.live && ref.show && cast.length) params.push(`live=${String(ref.live).replace(/-/g, '')}`, `show=${String(ref.show).replace(/-/g, '')}`);
  if (isSpecial) params.push('special=1');
  const head = params.length ? `${base}?${params.join('&')}` : base;
  if (!cast.length) return head;
  let castStr = '';
  for (const name of cast) {
    const next = castStr ? `${castStr},${name}` : name;
    if ((head.length + 12 + encodeURIComponent(next).length) > 1900) break;
    castStr = next;
  }
  return castStr ? `${head}${params.length ? '&' : '?'}auto_cast=${encodeURIComponent(castStr)}` : head;
}

/** events.json の公演に入れる、ペンライト設定の項目（penlightNames は、拡張機能が live と show から読む名前の一覧） */
function penlightFields(names, isSpecial, ref) {
  return { penlightCastCount: names.length, penlightNames: names, penlightUrl: buildPenlightUrl(names, isSpecial, ref) };
}

/* =====================================================================
 * 日時の解析（公演ラベル → 開演日時）
 * ===================================================================== */
const dkey = label => (String(label).split(/[:：]/)[0] || '').trim();   // Pages の公演キーと同じ規則
function inferYear(m, d, anchorIso) {
  const a = Date.parse(anchorIso.slice(0, 10) + 'T00:00:00Z'), y0 = new Date(a).getUTCFullYear();
  let best = y0, bd = Infinity;
  for (const y of [y0 - 1, y0, y0 + 1]) { const diff = Math.abs(Date.UTC(y, m - 1, d) - a); if (diff < bd) { best = y; bd = diff; } }
  return best;
}
function parseLabelDate(label, anchorIso) {
  const pad = n => String(n).padStart(2, '0');
  let y, m, d;
  const full = label.match(/(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日/);
  if (full) { y = +full[1]; m = +full[2]; d = +full[3]; }
  else {
    const md = label.match(/(\d{1,2})月\s*(\d{1,2})日/);
    if (!md) return null;
    m = +md[1]; d = +md[2]; y = anchorIso ? inferYear(m, d, anchorIso) : new Date().getFullYear();
  }
  const date = `${y}-${pad(m)}-${pad(d)}`;
  const st = label.match(/開演\s*(\d{1,2}):(\d{2})/), op = label.match(/開場\s*(\d{1,2}):(\d{2})/);
  return { date, start: st ? `${date}T${pad(+st[1])}:${st[2]}:00+09:00` : date, open: op ? `${pad(+op[1])}:${op[2]}` : '' };
}

/* =====================================================================
 * 公演名の正規化：「第一公演 ～友藍～」のように、何日目か分からない名前を「Day1 昼」などに直す
 *   - 同じ日に1公演 → Day1 / 2公演 → Day1 昼・Day1 夜 / 3公演 → 朝・昼・夜 / 4公演 → 朝・昼・夕・夜
 *   - 元の公演名は、ラベルの末尾に（）で残す。日付が読めないときは、そのまま
 * ===================================================================== */
function normalizeScheduleKeys(rows, anchorIso) {
  const same = rows.map(r => ({ ...r, title: '' }));
  if (rows.every(r => /^day\s*\d/i.test(r.key.trim()))) return same;
  const parsed = rows.map(r => ({ r, d: parseLabelDate(r.label, anchorIso), t: r.label.match(/開演\s*(\d{1,2}):(\d{2})/) }));
  if (parsed.some(p => !p.d)) return same;
  const dates = uniq(parsed.map(p => p.d.date)).sort();
  const hourOf = p => (p.t ? +p.t[1] * 60 + +p.t[2] : 0);
  const tod = m => (m < 11 * 60 ? '朝' : m < 16 * 60 ? '昼' : '夜');
  const RANK = { 2: ['昼', '夜'], 3: ['朝', '昼', '夜'], 4: ['朝', '昼', '夕', '夜'] };
  const out = new Array(rows.length);
  dates.forEach((date, di) => {
    const group = parsed.map((p, i) => ({ ...p, i })).filter(p => p.d.date === date).sort((a, b) => hourOf(a) - hourOf(b) || a.i - b.i);
    let names;
    if (group.length === 1) names = [''];
    else {
      const byHour = group.map(p => tod(hourOf(p)));
      names = new Set(byHour).size === byHour.length ? byHour : (RANK[group.length] || group.map(p => (p.t ? `${p.t[1].padStart(2, '0')}:${p.t[2]}` : '')));
    }
    group.forEach((p, gi) => {
      const key = `Day${di + 1}${names[gi] ? ' ' + names[gi] : ''}`;
      const colon = p.r.label.search(/[:：]/);
      const rest = (colon >= 0 ? p.r.label.slice(colon + 1) : p.r.label).trim();
      const orig = p.r.key.trim();
      out[p.i] = { ...p.r, key, label: `${key}: ${rest}${orig && orig !== key ? `（${orig}）` : ''}`, title: orig };
    });
  });
  return out;
}

/* =====================================================================
 * 公演日程の1行 → 表示ラベル
 *   表示ラベルに日付・開演の時刻が入っていればそれを使う（手で書いたラベルを優先）。
 *   なければ、行の「開演日時」「開場時刻」の列から組み立てる。公演名は「公演名」列（なければラベル中の「」）から、末尾に「」で付ける
 * ===================================================================== */
const WD = ['日', '月', '火', '水', '木', '金', '土'];
function jstParts(iso) {   // 'YYYY-MM-DDTHH:mm...' → { date, time }（日本時間）
  if (!iso) return null;
  if (!iso.includes('T')) return { date: iso.slice(0, 10), time: '' };
  const hasZone = /(Z|[+-]\d{2}:\d{2})$/.test(iso);
  if (!hasZone || /\+09:00$/.test(iso)) return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
  const d = new Date(iso); if (isNaN(d)) return null;
  const f = d.toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }); return { date: f.slice(0, 10), time: f.slice(11, 16) };
}
function timeText(p, name) {
  const c = p.properties[name]; if (!c) return '';
  if (c.type === 'date') return (jstParts(c.date?.start || '') || {}).time || '';
  const m = propText(c).match(/(\d{1,2})[:：](\d{2})/); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}
/** 公演名として扱わない文字列（「第一公演」「昼公演」「Day1」など、公演の呼び名・順番だけのもの） */
const isGenericName = n => /^(第[一二三四五六七八九十\d]+(公演|部)|[朝昼夕夜](公演|の部)?|Day\s*\d.*|DAY\s*\d.*|\[.*\]|［.*］|【.*】|LIVE|ライブ)$/i.test(String(n || '').trim());
const stripWrap = t => { t = String(t || '').trim(); let m = t.match(/^[（(]([\s\S]+)[）)]$/); if (m) return m[1].trim(); m = t.match(/^「([\s\S]+)」$/); if (m) return m[1].trim(); return t; };
/** 表示ラベルの「開演HH:MM」より後ろにある文字を、公演名（サブタイトル）とみなす。（）や「」で囲まれていれば外す。♡・「」などの記号は、そのまま残す */
function nameFromRemainder(body) {
  const m = String(body || '').match(/開演\s*\d{1,2}:\d{2}\s*([\s\S]*)$/); if (!m) return '';
  const rest = m[1].replace(/^[\s\/／・,，、]+/, '').trim();
  if (!rest || rest.length > 80) return '';
  const n = stripWrap(rest);
  return n && !isGenericName(n) && /[A-Za-z0-9ぁ-んァ-ヶ一-龠♡♥☆★～〜]/.test(n) ? n : '';
}
function composeSchedLabel(key, p) {
  let label = propText(p.properties['表示ラベル']) || '';
  const colon = label.search(/[:：]/);
  let body0 = label.trim();
  if (key && body0.startsWith(key)) body0 = body0.slice(key.length).replace(/^\s*[:：]\s*/, '').trim();   // 先頭に公演キーがあれば外す（後で付け直す）
  else if (/^\s*Day\s*\d/i.test(label) && colon >= 0) body0 = label.slice(colon + 1).trim();
  const st = jstParts(dateStart(p, '開演日時')), open = timeText(p, '開場時刻');
  const hasTime = /開演\s*\d{1,2}:\d{2}/.test(body0);
  let body = body0;
  if (!hasTime && (st?.time || open)) {
    const dm = body0.match(/(?:\d{4}年\s*)?\d{1,2}月\s*\d{1,2}日(?:\s*[（(][^）)]*[）)])?/);
    const dateText = st?.date ? `${+st.date.slice(0, 4)}年${+st.date.slice(5, 7)}月${+st.date.slice(8, 10)}日(${WD[new Date(`${st.date}T00:00:00+09:00`).getDay()]})` : (dm ? dm[0] : '');
    const times = [open ? `開場${open}` : '', st?.time ? `開演${st.time}` : ''].filter(Boolean).join('/');
    const rest = body0.replace(dm ? dm[0] : '', '').trim();
    body = [dateText, times, rest].filter(Boolean).join(' ');
  } else if (!/\d{1,2}月\s*\d{1,2}日/.test(body0) && st?.date) {
    body = `${+st.date.slice(0, 4)}年${+st.date.slice(5, 7)}月${+st.date.slice(8, 10)}日(${WD[new Date(`${st.date}T00:00:00+09:00`).getDay()]}) ${body0}`.trim();
  }
  const colName = propText(p.properties['公演名']).trim();
  const name = colName || nameFromRemainder(body);   // 「公演名」列があればそれを、なければ表示ラベルの開演時刻のあとの文字を、公演名とする
  if (!colName && name) body = body.replace(/(開演\s*\d{1,2}:\d{2})\s*[（(]([\s\S]+)[）)]\s*$/, (m0, t, inner) => isGenericName(inner) ? m0 : `${t} ${inner.trim()}`);   // 公演名が（）で囲まれていたら、（）を外す（記号を含め、名前はそのまま）
  if (colName && !body.includes(colName)) body = `${body} 「${colName}」`.trim();   // 列にだけ公演名があるときは、ラベルの末尾に付ける（表示ラベルの手書きの表記は、そのまま）
  return { label: `${key}: ${body}`.replace(/:\s*$/, ''), name };
}
/** 同じ公演キー（例: Day1）が複数あるとき、開演時刻で「Day1 昼」「Day1 夜」のように分ける（1つにまとめてしまわないため） */
function splitDuplicateKeys(items) {
  const groups = new Map();
  items.forEach((it, i) => { const k = norm(it.key); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
  const out = items.map(it => ({ ...it }));
  const tod = m => (m < 11 * 60 ? '朝' : m < 16 * 60 ? '昼' : '夜');
  for (const idx of groups.values()) {
    if (idx.length < 2) continue;
    const mins = idx.map(i => { const t = items[i].text.match(/開演\s*(\d{1,2}):(\d{2})/); return t ? +t[1] * 60 + +t[2] : null; });
    if (mins.some(m => m === null)) continue;   // 時刻がなければ分けられない
    const order = idx.map((i, n) => ({ i, m: mins[n] })).sort((a, b) => a.m - b.m);
    const RANK = { 2: ['昼', '夜'], 3: ['朝', '昼', '夜'], 4: ['朝', '昼', '夕', '夜'] };
    let names = order.map(o => tod(o.m)); if (new Set(names).size !== names.length) names = RANK[order.length] || order.map(o => `${String(Math.floor(o.m / 60)).padStart(2, '0')}:${String(o.m % 60).padStart(2, '0')}`);
    order.forEach((o, n) => {
      const it = items[o.i], nk = `${it.key} ${names[n]}`;
      out[o.i].key = nk; out[o.i].text = it.text.replace(/^\s*[^:：]*[:：]/, `${nk}:`);
    });
  }
  return out;
}

/* =====================================================================
 * 受付枠の「現在の枠」の選び方（Pages と同じ考え方）
 *   受付中（締切が近い順） → 受付前（開始が近い順） → 終了（締切が新しい順）
 *   日時が同じ枠どうしは、新しく作られた枠を先にする（読み込んだ順番によって、選ばれる枠が変わらないように）
 * ===================================================================== */
function slotState(s, now = Date.now()) {
  const st = s.start ? Date.parse(s.start) : null, en = s.end ? Date.parse(s.end) : (s.until ? Date.parse(s.until) : null);   // until: 締切が書かれていない枠の、受付終了とみなす日時（withImpliedEnd）
  if (en && en < now) return 'closed';
  if (st && st > now) return 'before';
  return (st || en) ? 'open' : 'tbd';
}
function pickCurrent(slots, now = Date.now()) {
  if (!slots.length) return null;
  const by = st => slots.filter(s => slotState(s, now) === st);
  const t = (s, k) => (s[k] ? Date.parse(s[k]) : Infinity);
  const c = s => (s.created ? Date.parse(s.created) : Infinity);   // 作成日時がない枠（作ったばかり）は、いちばん新しい扱い
  const newer = (a, b) => (c(b) - c(a)) || 0;
  const open = by('open').sort((a, b) => (t(a, 'end') - t(b, 'end')) || newer(a, b));
  if (open.length) return open[0];
  const before = by('before').sort((a, b) => (t(a, 'start') - t(b, 'start')) || newer(a, b));
  if (before.length) return before[0];
  const closed = by('closed').sort((a, b) => ((b.end ? Date.parse(b.end) : 0) - (a.end ? Date.parse(a.end) : 0)) || newer(a, b));
  if (closed.length) return closed[0];
  return slots[0];
}

/**
 * 締切が書かれていない受付枠の扱い（受付枠DBの値は変えず、「今の枠」の判定と表示だけに使う）
 *   ・当日券: 最後の公演の開演時刻を締切とみなす（それより後には買えないため）。表示もこの締切にする
 *   ・それ以外: ライブの最終日が終わったら受付終了とみなす（締切は表示しない）
 *   以前は、締切のない当日券がライブの後もずっと「受付中」扱いになり、終わった受付として表示され続けていた
 */
function withImpliedEnd(slots, livePage, schedPages) {
  const lastDay = (dateEnd(livePage, 'ライブ開催日') || dateStart(livePage, 'ライブ開催日')).slice(0, 10);
  const dayEnd = lastDay ? `${lastDay}T23:59:00.000+09:00` : '';
  const shows = schedPages.map(p => dateStart(p, '開演日時')).filter(x => x && x.includes('T')).sort((a, b) => Date.parse(a) - Date.parse(b));
  const lastShow = shows[shows.length - 1] || '';
  return slots.map(x => {
    if (x.end) return x;
    if (/当日/.test(x.name || '') && (lastShow || dayEnd)) return { ...x, end: lastShow || dayEnd, impliedEnd: true };
    return dayEnd ? { ...x, until: dayEnd } : x;
  });
}
/**
 * 「〜各公演前日23:00」のように、公演ごとの書き方になっている締切を、日時にする（最後の公演日の前日のその時刻）
 *   AIはこの書き方を日時にできず、締切を空にする（xR LIVE REVIVAL・デレ15thPARTY の一般販売2次(先着)）。
 *   締切が空だと、Notionの状況が「終了」になり、ポータルにも締切が出ないため、記事の文から補う。
 *   記事に受付の名前があるときは、その名前のすぐ後ろ（200文字以内）にある書き方だけを使う（別の受付の締切を取らないため）
 */
function relativeDeadline(text, tier, lastDay) {
  if (!text || !lastDay || /当日/.test(tier || '')) return '';
  const t = String(text).normalize('NFKC'), key = String(tier || '').normalize('NFKC').replace(/\s/g, '');
  const hits = [...t.matchAll(/各?公演日?の?前日[\s]*(\d{1,2})[:時](\d{2})?/g)].map(m => ({ at: m.index, hm: `${m[1].padStart(2, '0')}:${m[2] || '00'}` }));
  if (!hits.length) return '';
  const flat = t.replace(/\s/g, ''), pos = [];
  for (let i = key ? flat.indexOf(key) : -1; i >= 0; i = flat.indexOf(key, i + 1)) pos.push(i);
  let hm = '';
  if (pos.length) {   // 空白を除いた文での位置に合わせて比べる
    const at = h => t.slice(0, h.at).replace(/\s/g, '').length;
    const near = hits.filter(h => pos.some(p => at(h) > p && at(h) - p <= 200));
    if (!near.length) return '';
    hm = near[0].hm;
  } else {
    const all = [...new Set(hits.map(h => h.hm))];
    if (all.length !== 1) return '';   // 受付の名前が見つからず、時刻も複数あるときは、どれか分からないので補わない
    hm = all[0];
  }
  if (Number(hm.slice(0, 2)) > 23) return '';
  const d = new Date(`${lastDay.slice(0, 10)}T00:00:00+09:00`); d.setTime(d.getTime() - 864e5);
  const prev = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(d);
  return `${prev}T${hm}:00+09:00`;
}
/**
 * 現在の受付枠の当落発表日（events.json に出す値）。基本は受付枠DBの値。
 * 受付枠の値が空のときだけ、ライブ行に手で入力された「当落発表日」を使う。ただし次の場合は使わない（古い写しの可能性があるため）
 *   ・先着・リセールの枠 ／ 受付の締切より前の日付 ／ 同じライブの別の受付枠の当落発表日と同じ日付（以前の枠の写し）
 */
function effectiveLottery(livePage, cur, slots) {
  if (!cur) return { value: '', source: '' };
  if (cur.lottery) return { value: cur.lottery, source: 'slot' };
  if (cur.kind === '先着' || /リセール/.test(cur.name || '')) return { value: '', source: '' };
  const v = dateStart(livePage, '当落発表日'), day = v.slice(0, 10);
  if (!day) return { value: '', source: '' };
  if (cur.end && day < cur.end.slice(0, 10)) return { value: '', source: '' };
  if (slots.some(x => x !== cur && (x.lottery || '').slice(0, 10) === day)) return { value: '', source: '' };
  return { value: v, source: 'live' };
}

/* =====================================================================
 * Notion 4DB の読み込み
 * ===================================================================== */
const S = { live: null, slot: null, sched: null, log: null, merch: null };
async function loadDb(id) {
  const meta = await api(() => notion.databases.retrieve({ database_id: id }));
  return { id, meta, pages: await queryAll(id), rel: {} };
}
async function loadAll() {
  for (const [k, v] of Object.entries({ NOTION_DB_ID: ENV.live, NOTION_SLOT_DB_ID: ENV.slot, NOTION_SCHEDULE_DB_ID: ENV.sched, NOTION_LOG_DB_ID: ENV.log }))
    if (!v) throw new Error(`${k} が未設定です（GitHubのSecretsと、ワークフローのenvを確認してください）`);
  S.live = await loadDb(ENV.live); S.slot = await loadDb(ENV.slot); S.sched = await loadDb(ENV.sched); S.log = await loadDb(ENV.log);
  S.merch = ENV.merch ? await loadDb(ENV.merch) : null;
  if (S.merch) { S.merch.rel.live = relName(S.merch.meta, 'ライブ'); if (!S.merch.rel.live) throw new Error('物販DBに、ライブへのリレーション列がありません'); }
  S.slot.rel.live = relName(S.slot.meta, 'ライブ');
  S.sched.rel.live = relName(S.sched.meta, 'ライブ');
  S.log.rel.live = relName(S.log.meta, 'ライブ');
  if (!S.slot.rel.live) throw new Error('受付枠DBに、ライブへのリレーション列（「ライブ」または「ライブリンク」）がありません');
  if (!S.sched.rel.live) throw new Error('公演日程DBに、ライブへのリレーション列がありません');
}
function replacePage(db, page) {
  if (!page || page.__dry) return;
  const i = db.pages.findIndex(p => p.id === page.id);
  if (i >= 0) db.pages[i] = page; else db.pages.push(page);
}

/* ---- 受付枠 / 公演日程 の、ページ → 扱いやすい形 ---- */
function toSlot(p) {
  const name = propText(p.properties['枠名']) || titleOf(p, S.slot.meta).split('｜').slice(1).join('｜');
  const kind = propText(p.properties['種別']) || (/先着/.test(name) ? '先着' : '抽選');
  return { id: p.id, name, kind, start: dateStart(p, '受付開始'), end: dateStart(p, '締切'), lottery: dateStart(p, '当落発表日'), locked: isLocked(p), created: p.created_time || '' };
}
/* ---- 受付枠の名前 ----
 *   ・基本は現地チケットなので、先頭の「現地チケット」「現地」は付けない（例: 現地チケット 一般販売(先着) → 一般販売(先着)）
 *   ・同じ受付かどうかは、その名前で比べる。「一般発売」と「一般販売」も同じとみなす */
function cleanTier(s) {
  const t = String(s || '').trim();
  const r = t.replace(/^現地(?:チケット[\s　]*[・:：]?|[\s　]*[・:：]|[\s　]+)[\s　]*/, '').trim();
  return r && r !== t && !/^配信/.test(r) ? r : t;   // 「現地・配信セット」のようなものは、そのまま
}
const tierKey = s => norm(cleanTier(s)).replace(/発売/g, '販売');
const tierBase = s => tierKey(s).replace(/[(（](先着|抽選)[)）]/g, '');   // 「一般販売(先着)」と「一般発売」を同じとみなすため（種別も同じときだけ）
// 「先行販売」のような総称の受付名。正式な名前（例: アソビストア一般会員先行）が分かったら、そちらに直す
const GENERIC_TIER = /^(先行|先行販売|先行受付|先行抽選|抽選|抽選販売|チケット先行|チケット販売|販売|一般販売|一般)$/;
const slotsOfLive = liveId => S.slot.pages.filter(p => relIds(p, S.slot.rel.live).includes(liveId)).map(toSlot);
const schedPagesOfLive = liveId => S.sched.pages
  .filter(p => relIds(p, S.sched.rel.live).includes(liveId))
  .sort((a, b) => (a.properties['順番']?.number ?? 99) - (b.properties['順番']?.number ?? 99));

/* =====================================================================
 * サイドピーク（ページ本文）の自動生成：DBの項目から組み立てる
 * ===================================================================== */
function buildBodyBlocks(live, schedRows, special) {
  const blocks = [];
  if (live.officialUrl) blocks.push({ object: 'block', type: 'callout', callout: { icon: { type: 'emoji', emoji: '🔗' }, color: 'blue_background',
    rich_text: [{ type: 'text', text: { content: `${live.fullName || live.title} (イベント公式サイトへ)`, link: { url: live.officialUrl } }, annotations: { bold: true } }] } });
  blocks.push({ object: 'block', type: 'heading_3', heading_3: { rich_text: [{ type: 'text', text: { content: '📍 開催・アクセス・ペンライト連携' } }] } });
  let venueRt;
  if (live.venue && live.venue !== '未定') {
    venueRt = [
      { type: 'text', text: { content: '会場：' }, annotations: { bold: true } },
      { type: 'text', text: { content: `${live.venue} (🗺️マップ)`, link: { url: live.mapUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(live.venue)}` } }, annotations: { bold: true } },
      { type: 'text', text: { content: ' ｜ ' } },
      { type: 'text', text: { content: '🌐公式アクセス情報', link: { url: live.accessUrl || `https://www.google.com/search?q=${encodeURIComponent(live.venue + ' 公式 アクセス')}` } } },
      { type: 'text', text: { content: `\n🚃 最寄り駅：${live.station || '情報なし'}` } },
    ];
  } else venueRt = [{ type: 'text', text: { content: '会場：未定' } }];
  blocks.push({ object: 'block', type: 'callout', callout: { icon: { type: 'emoji', emoji: '🏟️' }, color: 'gray_background', rich_text: venueRt } });
  for (const r of schedRows) {
    const key = r.key, cast = r.cast, label = r.label || key;
    const countText = cast.length ? `（出演: ${cast.length}名 自動セット）` : '（手動セット画面へ）';
    const para = special ? [
      { type: 'text', text: { content: '🎨 ' } },
      { type: 'text', text: { content: `${key} のペンライト設定を作成する【特別カラー対応】${countText}`, link: { url: buildPenlightUrl(cast, true, { live: live.liveId, show: r.id }) } }, annotations: { bold: true, color: 'purple' } },
      { type: 'text', text: { content: ' ｜ ' }, annotations: { color: 'gray' } },
      { type: 'text', text: { content: '通常色で作成', link: { url: buildPenlightUrl(cast, false, { live: live.liveId, show: r.id }) } }, annotations: { color: 'gray' } },
    ] : [
      { type: 'text', text: { content: '🪄 ' } },
      { type: 'text', text: { content: `${key} のペンライト設定を作成する${countText}`, link: { url: buildPenlightUrl(cast, false, { live: live.liveId, show: r.id }) } }, annotations: { bold: true, color: 'purple' } },
    ];
    blocks.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: {
      rich_text: [{ type: 'text', text: { content: label }, annotations: { bold: true } }],
      children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: para } }] } });
  }
  return blocks;
}
/* ---- ライブ行の一覧表示用の列（受付枠・受付期間・当落発表日）と、サイドピーク ----
 *   どちらも、受付枠DB・公演日程DBの内容の写し。記事を処理したときに加えて、毎回の同期（refreshLiveViews）でも、DBの今の内容に合わせる
 *   （以前は記事を処理したときだけ書き直していたため、受付の切り替わりや、Notionでの出演者の手直しが反映されず、古いまま残っていた） */
function currentSlotOf(live) {
  const slots = withImpliedEnd(slotsOfLive(live.id), live, schedPagesOfLive(live.id));
  return { cur: pickCurrent(slots), slots };
}
function liveViewProps(live) {
  const { cur, slots } = currentSlotOf(live);
  if (!cur) return null;
  const meta = S.live.meta, props = {};
  put(meta, props, '受付枠', cur.name);
  put(meta, props, '受付期間', cur.start && cur.end ? { start: cur.start, end: cur.end } : (cur.start || cur.end || null));
  // 受付枠に当落発表日がなく、ライブ行にだけ手入力されている場合は、その値を消さない
  const el = effectiveLottery(live, cur, slots);
  if (el.source !== 'live') put(meta, props, '当落発表日', cur.lottery || null);
  return props;
}
function liveViewChanged(live) {
  const { cur, slots } = currentSlotOf(live);
  if (!cur) return false;
  const eq = (a, b) => sameDate(a || '', b || '');
  if (propText(live.properties['受付枠']) !== cur.name) return true;
  if (!eq(dateStart(live, '受付期間'), cur.start || cur.end) || !eq(dateEnd(live, '受付期間'), cur.start && cur.end ? cur.end : '')) return true;
  return effectiveLottery(live, cur, slots).source !== 'live' && !eq(dateStart(live, '当落発表日'), cur.lottery);
}
/**
 * ライブ行の受付期間に手で終了日時が入れられていて、受付枠DBの同じ枠の締切が空のときは、その日時を受付枠DBの締切に写す。
 *   ライブ行の受付期間は受付枠DBの写しで、同期のたびに受付枠DBに合わせて書き直す。そのため以前は、ライブ行だけを手で直すと、
 *   次の同期で終了日時が消えていた（xR LIVE REVIVAL の一般販売2次(先着)）。
 *   受付枠の名前と開始日時がライブ行と同じ枠だけに写す（前の枠の値が残っているだけの場合や、当日券の締切として自動で書いた値は写さない）
 */
async function adoptManualDeadlines() {
  let n = 0;
  for (const live of S.live.pages) {
    const end = dateEnd(live, '受付期間'), start = dateStart(live, '受付期間'), name = propText(live.properties['受付枠']);
    if (!end || !start || !name || isLocked(live) || Date.parse(end) <= Date.parse(start)) continue;
    const scheds = schedPagesOfLive(live.id);
    const slot = slotsOfLive(live.id).find(s => !s.end && !s.locked && s.name === name && sameDate(s.start, start));
    if (!slot) continue;
    const implied = withImpliedEnd([slot], live, scheds)[0].end;   // 当日券の締切（最後の公演の開演時刻）として、チェッカーが書いた値
    if (implied && sameDate(implied, end)) continue;
    const props = {}; put(S.slot.meta, props, '締切', end);
    if (!Object.keys(props).length) continue;
    try {
      const u = await W.update({ page_id: slot.id, properties: props }); if (u) replacePage(S.slot, u);
      n++; console.log(` ├─ ✍ ${titleOf(live, S.live.meta)}: ライブ行に入力された締切（${fmtJ(end)}）を、受付枠DBの「${name}」に写しました`);
    } catch (e) { warn(`${titleOf(live, S.live.meta)}: ライブ行の締切を受付枠DBに写せませんでした（${e.message}）`); }
  }
  return n;
}
let _bh = null;
const bodyHashes = () => (_bh = _bh || (readMeta().bodies || {}));   // ライブごとの、最後に作ったサイドピークの内容のハッシュ（変わったときだけ作り直す）
function bodyOf(live, special = false, fullName = '') {
  const info = { liveId: live.id, title: titleOf(live, S.live.meta), fullName: propText(live.properties['正式名称']) || fullName, venue: propText(live.properties['会場']), station: propText(live.properties['最寄り駅']),
    mapUrl: propText(live.properties['地図URL']), accessUrl: propText(live.properties['アクセスURL']), officialUrl: propText(live.properties['公式URL']) };
  const rows = schedPagesOfLive(live.id).map(p => ({ id: p.id, key: propText(p.properties['Day']), label: propText(p.properties['表示ラベル']), cast: cleanCastList(propText(p.properties['出演者']).split(',')) }));
  const blocks = buildBodyBlocks(info, rows, special || isOn(live.properties['特別カラー']));
  // 先頭の「v2」は作り方の版。作り方（古い形式のブロックの消し方など）を変えたときに上げると、次の同期で、これからのライブのサイドピークを一度作り直す
  return { blocks, hash: crypto.createHash('sha1').update('v2|' + JSON.stringify(blocks)).digest('hex').slice(0, 12) };
}
/** 毎回の同期で、ライブ行の一覧表示用の列とサイドピークを、DBの今の内容に合わせる（変わったものだけ書き直す。ロック中のライブは触らない） */
async function refreshLiveViews() {
  const today = nowJST(), bh = bodyHashes();
  let rows = 0, bodies = 0;
  for (const live of S.live.pages) {
    const title = titleOf(live, S.live.meta);
    if (!title || isLocked(live)) continue;
    try {
      if (liveViewChanged(live)) {
        const props = liveViewProps(live);
        if (props && Object.keys(props).length) { const u = await W.update({ page_id: live.id, properties: props }); if (u) replacePage(S.live, u); rows++; console.log(` ├─ 🔄 ${title}: 一覧の受付枠・受付期間を、受付枠DBの今の枠（${currentSlotOf(live).cur.name}）に合わせました`); }
      }
      const b = bodyOf(live);
      if (bh[live.id] === b.hash) continue;
      const end = (dateEnd(live, 'ライブ開催日') || dateStart(live, 'ライブ開催日')).slice(0, 10);
      // まだ記録がない終わったライブは、作り直さずに記録だけする（初回に、過去のライブまで全部書き直さないため）
      if (bh[live.id] === undefined && end && end < today) { if (!DRY) bh[live.id] = b.hash; continue; }
      await rebuildBody(live.id, b.blocks);
      if (!DRY) bh[live.id] = b.hash;
      bodies++; console.log(` ├─ 📝 ${title}: サイドピークを、公演日程DBの今の内容で作り直しました`);
    } catch (e) { warn(`${title}: 一覧の列・サイドピークを最新にできませんでした（${e.message}）`); }
  }
  if (!rows && !bodies) console.log(' ├─ 一覧の列・サイドピークは、すべて最新でした');
}
/**
 * サイドピークの、自動で作ったブロックか（作り直すときに消すもの。手で書いたメモ等は残す）
 *   古い形式（ペンライト設定のリンクを、子ブロックなしの箇条書きや段落に直接書いていたもの）も含める。
 *   以前はこれを見分けられず、作り直すたびに古い人数のリンクがページの先頭に残っていた（SideM×シャニ合同の「29名」など）
 */
function isGeneratedBlock(b) {
  const penlight = rt => (rt || []).some(t => /penlight-supporter\.onrender\.com/.test(t.href || t.text?.link?.url || ''));
  return (b.type === 'callout' && ['🔗', '🏟️'].includes(b.callout?.icon?.emoji)) ||
    (b.type === 'heading_3' && plain(b.heading_3?.rich_text).startsWith('📍')) ||
    (b.type === 'bulleted_list_item' && (b.has_children || penlight(b.bulleted_list_item?.rich_text))) ||
    (b.type === 'paragraph' && penlight(b.paragraph?.rich_text));
}
// 自動生成した種類のブロックだけを入れ替える（手で書いたメモ等は残す）
async function rebuildBody(pageId, blocks) {
  if (DRY) { console.log(' │ [DRY] サイドピークを再生成'); return; }
  const res = await api(() => notion.blocks.children.list({ block_id: pageId, page_size: 100 }));
  for (const b of res.results) if (isGeneratedBlock(b)) await W.del(b.id);
  await W.append(pageId, blocks);
}

/* =====================================================================
 * 1件のイベント（AIの抽出結果）を反映する
 * ===================================================================== */
const brandsOf = p => (p.properties['ブランド']?.multi_select || []).map(o => o.name);
const startOf = p => dateStart(p, 'ライブ開催日');

function findLive(full, short, ev, brands) {
  const names = [norm(short), norm(full)];
  let hit = S.live.pages.find(p => names.includes(norm(titleOf(p, S.live.meta))));
  if (!hit && isValidDate(ev.live_date)) {
    const cands = S.live.pages.filter(p => startOf(p).slice(0, 10) === ev.live_date);
    hit = cands.find(p => brandsOf(p).some(b => brands.includes(b)));
  }
  return hit || null;
}

async function applyEvent(ev, article) {
  const full = ev.full_official_name || ev.base_live_name || article.title || 'アイマスイベント';
  const short = enforceShortName(ev.short_name, full);
  const brands = normalizeBrands(ev.brands, full);
  const special = isSpecialColorEvent(ev, full);
  const emoji = selectEventEmoji(ev, full);
  const linkUrl = (ev.official_url && ev.official_url.startsWith('http')) ? ev.official_url : article.url;
  const venue = (ev.venues || '').trim(), station = (ev.nearest_station || '').trim();
  const meta = S.live.meta;
  let bodyChanged = false, created = false;

  /* --- ライブ本体（空欄だけ埋める。ロック中は触らない） --- */
  let live = findLive(full, short, ev, brands);
  if (!live) {
    const props = {};
    put(meta, props, titleName(meta), short);
    put(meta, props, 'ブランド', brands);
    if (isValidDate(ev.live_date)) {
      const d = { start: ev.live_date };
      if (isValidDate(ev.live_end_date) && ev.live_end_date !== ev.live_date) d.end = ev.live_end_date;
      put(meta, props, 'ライブ開催日', d);
    }
    put(meta, props, '正式名称', full);
    if (venue && venue !== '未定') {
      put(meta, props, '会場', venue); put(meta, props, '最寄り駅', station);
      put(meta, props, '地図URL', `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue)}`);
      put(meta, props, 'アクセスURL', `https://www.google.com/search?q=${encodeURIComponent(venue + ' 公式 アクセス')}`);
    }
    put(meta, props, '公式URL', linkUrl);
    put(meta, props, '特別カラー', special);
    if (ev.is_xr === true || XR_RE.test(ev.ticket_tier || '')) put(meta, props, 'XR', true);
    put(meta, props, '最終自動更新', new Date().toISOString());
    live = await W.create({ parent: { database_id: S.live.id }, icon: { type: 'emoji', emoji }, properties: props });
    replacePage(S.live, live); created = true; bodyChanged = true;
    news.push(`⭐ 新しいライブ: ${short}（${ev.live_date || '日付未定'}${venue && venue !== '未定' ? ` / ${venue}` : ''}）\n　記事: ${article.url}`);
    console.log(` ├─ ⭐ 新規登録: ${emoji}『${short}』（${ev.live_date || '日付未定'}〜${ev.live_end_date || ev.live_date || ''}${special ? ' / 🎨特別カラー' : ''}）`);
  } else if (!isLocked(live)) {
    const props = {};
    const empty = (name, type) => { const c = live.properties[name]; if (!c) return false; return type === 'rich_text' ? !plain(c.rich_text) : type === 'url' ? !c.url : type === 'multi' ? !(c.multi_select || []).length : !c.date; };
    const fill = (name, val, type) => { if (val && empty(name, type) && put(meta, props, name, val)) bodyChanged = true; };
    fill('正式名称', full, 'rich_text');
    if (venue && venue !== '未定') {
      fill('会場', venue, 'rich_text'); fill('最寄り駅', station, 'rich_text');
      fill('地図URL', `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue)}`, 'url');
      fill('アクセスURL', `https://www.google.com/search?q=${encodeURIComponent(venue + ' 公式 アクセス')}`, 'url');
    }
    fill('公式URL', linkUrl, 'url'); fill('ブランド', brands, 'multi');
    if (isValidDate(ev.live_date)) {
      const cur = startOf(live).slice(0, 10);
      if (!cur) { const d = { start: ev.live_date }; if (isValidDate(ev.live_end_date) && ev.live_end_date !== ev.live_date) d.end = ev.live_end_date; put(meta, props, 'ライブ開催日', d); bodyChanged = true; }
      else if (cur !== ev.live_date) warn(`『${titleOf(live, meta)}』: 記事の公演日(${ev.live_date})が登録済み(${cur})と異なります。変更が必要なら手で直してください`);
    }
    if (special && !isOn(live.properties['特別カラー']) && put(meta, props, '特別カラー', true)) bodyChanged = true;
    if ((ev.is_xr === true || XR_RE.test(ev.ticket_tier || '')) && live.properties['XR']?.type === 'checkbox' && !isOn(live.properties['XR'])) put(meta, props, 'XR', true);
    if (Object.keys(props).length) { const u = await W.update({ page_id: live.id, properties: props }); if (u) { replacePage(S.live, u); live = u; } }
    console.log(` ├─ 🔄 既存: 『${titleOf(live, meta)}』を確認${Object.keys(props).length ? '（空欄を補完）' : ''}`);
  } else console.log(` ├─ 🔒 ロック中: 『${titleOf(live, meta)}』のライブ本体は更新しません`);

  const liveTitle = titleOf(live, meta) || short;

  /* --- 受付枠 --- */
  let newSlot = null;
  const tier = cleanTier(ev.ticket_tier);
  if (tier) {
    const kind = (ev.ticket_kind === '先着' || ev.ticket_kind === '抽選') ? ev.ticket_kind : (/先着/.test(tier) ? '先着' : '抽選');
    const start = toNotionDate(ev.apply_start_date);
    let end = toNotionDate(ev.deadline_date);
    if (start && !end) {   // 「〜各公演前日23:00」のような締切は、AIが空にするため、記事の文から補う（relativeDeadline）
      const lastDay = (dateEnd(live, 'ライブ開催日') || dateStart(live, 'ライブ開催日') || ev.live_end_date || ev.live_date || '').slice(0, 10);
      end = relativeDeadline(article.text, tier, lastDay);
      if (end) console.log(` ├─ 🗓 「${tier}」の締切は公演ごとの書き方のため、最後の公演の前日（${fmtJ(end)}）としました`);
    }
    const lot = isValidDate(ev.result_date_notion) ? toNotionDate(ev.result_date_notion) : '';
    const mine = S.slot.pages.filter(p => relIds(p, S.slot.rel.live).includes(live.id));
    let existing = mine.find(p => tierKey(toSlot(p).name) === tierKey(tier)) || mine.find(p => { const s = toSlot(p); return s.kind === kind && tierBase(s.name) === tierBase(tier); });
    // AIは記事ごとに、同じ受付を違う名前で書くことがある（例: 「現地チケット 一般販売(先着)」と「一般販売(先着)」）。
    // 名前が違っても、同じライブで種別・受付開始・締切がすべて同じなら、同じ受付とみなして新しい枠は作らない
    if (!existing && (start || end)) {
      existing = mine.find(p => { const s = toSlot(p); return s.kind === kind && sameDate(start, s.start) && sameDate(end, s.end); });
      if (existing) console.log(` ├─ 🎫 「${tier}」は、登録済みの「${toSlot(existing).name}」と期間が同じため、同じ受付として扱います`);
    }
    let exName = existing ? toSlot(existing).name : tier;   // 登録済みの枠は、登録済みの名前のまま扱う
    const sm = S.slot.meta;
    // 登録済みの枠が「先行販売」のような総称で、今回の記事に正式な名前があるときは、正式な名前に直す（同じ受付と分かっているときだけ）
    if (existing && !isLocked(existing) && GENERIC_TIER.test(tierBase(exName)) && !GENERIC_TIER.test(tierBase(tier)) && tierKey(tier) !== tierKey(exName)) {
      const props = {}; put(sm, props, titleName(sm), `${liveTitle}｜${tier}`); put(sm, props, '枠名', tier);
      const u = await W.update({ page_id: existing.id, properties: props }); if (u) replacePage(S.slot, u);
      console.log(` ├─ 🏷 受付枠の名前を「${exName}」→「${tier}」に直しました（期間が同じ受付のため）`);
      news.push(`🏷 受付の名前を直しました: ${liveTitle}｜${exName} → ${tier}`);
      exName = tier;
    }
    if (!existing && !start && !end) {
      // 受付期間が書かれていない受付は登録しない（「後日発表」など。期間が発表された記事で登録する）。
      // 以前は、ここで期間なしの枠が作られ、受付中の枠と二重になっていた
      console.log(` ├─ ⏩ 受付枠「${tier}」は受付期間が書かれていないため、登録しません（期間が発表されたら登録します）`);
    } else if (!existing) {
      const props = {};
      put(sm, props, titleName(sm), `${liveTitle}｜${tier}`); put(sm, props, '枠名', tier);
      if (sm.properties['ライブ']?.type === 'rich_text') put(sm, props, 'ライブ', liveTitle);   // テキスト列が残っている場合のみ
      put(sm, props, S.slot.rel.live, [live.id]);
      put(sm, props, '種別', kind); put(sm, props, '受付開始', start); put(sm, props, '締切', end);
      if (lot) put(sm, props, '当落発表日', lot);
      put(sm, props, '取得元記事URL', article.url); put(sm, props, '最終自動更新', new Date().toISOString());
      const pg = await W.create({ parent: { database_id: S.slot.id }, properties: props });
      if (!pg.__dry) newSlot = { page: pg, tier };
      if (!pg.__dry) replacePage(S.slot, pg); else S.slot.pages.push({ id: pg.id, properties: Object.fromEntries(Object.entries(props).map(([k]) => [k, null])) , __dry: true });
      console.log(` ├─ 🎫 受付枠を追加: ${tier}（${kind}）`);
      news.push(`🎫 新しい受付: ${liveTitle}｜${tier}（${kind}）\n　受付: ${fmtJ(start) || '未定'}${end ? ` 〜 ${fmtJ(end)}` : ' 〜'}${lot ? `　当落発表 ${fmtJ(lot)}` : ''}\n　記事: ${article.url}`);
    } else if (!isLocked(existing)) {
      const props = {};
      const changes = [];
      if (start && !sameDate(start, dateStart(existing, '受付開始'))) { put(sm, props, '受付開始', start); changes.push('開始'); }
      if (end && !sameDate(end, dateStart(existing, '締切'))) { put(sm, props, '締切', end); changes.push('締切'); }
      if (lot && !sameDate(lot, dateStart(existing, '当落発表日'))) { put(sm, props, '当落発表日', lot); changes.push('当落発表'); }
      if (changes.length) {
        put(sm, props, '取得元記事URL', article.url); put(sm, props, '最終自動更新', new Date().toISOString());
        const u = await W.update({ page_id: existing.id, properties: props }); if (u) replacePage(S.slot, u);
        console.log(` ├─ 🎫 受付枠を更新: ${exName}（${changes.join('・')}）`);
        news.push(`🔄 受付の日程が変わりました: ${liveTitle}｜${exName}（${changes.join('・')}）\n　受付: ${fmtJ(start || dateStart(existing, '受付開始')) || '未定'}${(end || dateStart(existing, '締切')) ? ` 〜 ${fmtJ(end || dateStart(existing, '締切'))}` : ' 〜'}\n　記事: ${article.url}`);
      } else console.log(` ├─ 🎫 受付枠は変更なし: ${exName}`);
    } else console.log(` ├─ 🔒 受付枠「${exName}」はロック中のため更新しません`);
  }

  /* --- 公演日程 --- */
  const sm2 = S.sched.meta;
  const anchor = startOf(live) || ev.live_date || '';
  const liveStart = anchor.slice(0, 10), liveEnd = (dateEnd(live, 'ライブ開催日') || anchor).slice(0, 10);
  let schedChanged = false;
  const schedItems = splitDuplicateKeys((ev.schedules || []).map((s, i) => {
    let text = typeof s === 'string' ? s : (s.text || ''), name = typeof s === 'object' ? String(s.name || '').trim() : '';
    const tp = text.match(/^([\s\S]*開演\s*\d{1,2}:\d{2})\s*[（(]([\s\S]+)[）)]\s*$/);   // AIが公演名を末尾の（）で付けてきたときは、外して公演名に回す
    if (tp && !isGenericName(tp[2])) { text = tp[1].trim(); name = name || tp[2].trim(); }
    return { text, name, key: (text.includes(':') || text.includes('：')) ? dkey(text) : ((typeof s === 'object' && s.label) || dkey(text) || `Day${i + 1}`), cast: typeof s === 'object' ? s.cast : [] };
  }));
  for (let i = 0; i < schedItems.length; i++) {
    const { text, key, name } = schedItems[i];
    const hasNameCol = !!sm2.properties['公演名'];
    const labelText = name && !hasNameCol && !text.includes(name) ? `${text} 「${name}」` : text;   // 「公演名」列がないDBでは、ラベルの末尾に公演名を付ける
    const aiCast = isMerchArticle(article) ? [] : schedItems[i].cast;   // 物販・パンフの記事の名前は、出演者にしない
    const grounded = groundCast(cleanCastList(aiCast), article.text);
    if (grounded.dropped.length) warn(`${liveTitle} / ${key}: 記事の本文に見つからない出演者名をAIが返したため、登録しませんでした（${grounded.dropped.join('、')}）\n　記事: ${article.url}`);
    const cast = grounded.keep;
    const d = parseLabelDate(text, liveStart);
    if (d && liveStart && (Date.parse(d.date) < Date.parse(liveStart) - 864e5 || Date.parse(d.date) > Date.parse(liveEnd) + 864e5))
      warn(`${liveTitle} / ${key}: 公演日(${d.date})がライブ開催日(${liveStart}〜${liveEnd})の範囲外です`);
    let row = schedPagesOfLive(live.id).find(p => norm(propText(p.properties['Day'])) === norm(key));
    // 同じ公演でも、記事によってAIの付ける名前が変わることがある（「Day1 昼公演」と「Day1 夕公演」、「Day2」と「Day2 公演」など）。
    // 開演の日時が書かれていて、同じ開演日時の公演が1つだけ登録済みなら、新しい行は作らずにその行へ反映する
    if (!row && d && d.start.includes('T')) {
      const t = Date.parse(d.start);
      const same = schedPagesOfLive(live.id).filter(p => { const s = dateStart(p, '開演日時'); return s && s.includes('T') && Date.parse(s) === t; });
      if (same.length === 1) { row = same[0]; console.log(` ├─ 📅 公演 ${key}: 同じ開演日時の「${propText(row.properties['Day'])}」に反映します`); }
    }
    // 時刻があるかは、先頭の「Day1:」「Day1 昼公演:」を除いた部分で見る（以前は「Day1: 12月…」の「1: 12」を時刻と見間違えていた）
    const timed = /開演|開場|\d{1,2}\s*[:：]\s*\d{2}/.test(String(text).replace(/^\s*Day\s*\d+[^:：]*[:：]/i, ''));
    if (!row && !timed) {
      // 時刻の書かれていない記事（受付のお知らせなど）は「Day1」「Day2」のように日付だけで返ってくる。
      // 同じDay・同じ日の公演（「Day1 昼公演」など）が登録済みなら、日付だけの行は作らない（以前はここで余分な行ができていた）
      const n = (String(key).match(/^Day\s*(\d+)/i) || [])[1];
      const jst = v => { const t = Date.parse(v || ''); return isNaN(t) ? '' : new Date(t + 9 * 3600e3).toISOString().slice(0, 10); };
      const same = schedPagesOfLive(live.id).filter(p => { const k = propText(p.properties['Day']); return (n && new RegExp(`^Day\\s*${n}(?!\\d)`, 'i').test(k)) || (d && dateStart(p, '開演日時') && jst(dateStart(p, '開演日時')) === d.date.slice(0, 10)); });
      if (same.length === 1) row = same[0];   // 1つだけなら、その行に出演者などを足す
      else if (same.length > 1) { console.log(` ├─ ⏩ 公演 ${key}: 同じ日の公演（${same.map(p => propText(p.properties['Day'])).join('・')}）が登録済みのため、日付だけの行は作りません`); continue; }
    }
    if (!row) {
      const props = {};
      put(sm2, props, titleName(sm2), `${liveTitle} ${key}`); put(sm2, props, S.sched.rel.live, [live.id]);
      put(sm2, props, 'Day', key); put(sm2, props, '出演者', cast.join(',')); put(sm2, props, '順番', i + 1); put(sm2, props, '表示ラベル', labelText); if (name) put(sm2, props, '公演名', name);
      if (d) put(sm2, props, '開演日時', d.start);
      if (d?.open) put(sm2, props, '開場時刻', d.open);
      const pg = await W.create({ parent: { database_id: S.sched.id }, properties: props });
      replacePage(S.sched, pg.__dry ? { id: pg.id, properties: { 'ライブ': { relation: [{ id: live.id }] }, 'Day': { type: 'rich_text', rich_text: [{ plain_text: key }] }, '出演者': { type: 'rich_text', rich_text: [{ plain_text: cast.join(',') }] }, '表示ラベル': { type: 'rich_text', rich_text: [{ plain_text: text }] } } } : pg);
      schedChanged = true; console.log(` ├─ 📅 公演を追加: ${key}（出演 ${cast.length}名）`);
      if (!created) news.push(`📅 公演が追加されました: ${liveTitle} ${key}${d ? `（${fmtJ(d.date)}）` : ''}`);
    } else {
      const props = {}, changes = [];
      const oldCast = cleanCastList(propText(row.properties['出演者']).split(','));
      const merged = cleanCastList([...oldCast, ...cast]);
      if (merged.length !== oldCast.length) { put(sm2, props, '出演者', merged.join(',')); changes.push(`出演者 ${oldCast.length}→${merged.length}名`); }
      const oldLabel = propText(row.properties['表示ラベル']);
      // ラベルは、時刻のない行を補うときだけ書く（手で直したラベルを、再解析で上書きしない）
      if (!isLocked(row) && labelText && labelText !== oldLabel && /開演/.test(labelText) && !/開演/.test(oldLabel)) { put(sm2, props, '表示ラベル', labelText); changes.push('日時'); }
      if (name && hasNameCol && !propText(row.properties['公演名']) && put(sm2, props, '公演名', name)) changes.push('公演名');
      if (d && !dateStart(row, '開演日時') && put(sm2, props, '開演日時', d.start)) changes.push('開演日時');
      if (d?.open && !propText(row.properties['開場時刻']) && put(sm2, props, '開場時刻', d.open)) changes.push('開場時刻');
      if (changes.length) {
        const u = await W.update({ page_id: row.id, properties: props }); if (u) replacePage(S.sched, u);
        schedChanged = true; console.log(` ├─ 📅 公演を更新: ${propText(row.properties['Day']) || key}（${changes.join('・')}）`);
        if (merged.length > oldCast.length) news.push(`🎤 出演者が追加されました: ${liveTitle} ${propText(row.properties['Day']) || key}（${oldCast.length}名 → ${merged.length}名）`);
      }
    }
  }

  if (appRows && newSlot) {
    try { await appRows.ensureRows({ live, liveTitle, slotPage: newSlot.page, slotTier: newSlot.tier, schedPages: schedPagesOfLive(live.id) }); }
    catch (e) { warn(`申込記録の自動作成に失敗しました: ${e.message}`); }
  }

  /* --- 一覧表示用の列と、サイドピークを最新化 --- */
  if (!isLocked(live)) {
    const props = liveViewProps(live) || {};   // 既存のビュー（受付枠／受付期間／当落発表日）を壊さないよう、現在の枠の内容を書き戻す
    put(meta, props, '最終自動更新', new Date().toISOString());
    const u = await W.update({ page_id: live.id, properties: props }); if (u) { replacePage(S.live, u); live = u; }
    if (created || bodyChanged || schedChanged) {
      const b = bodyOf(live, special, full);
      await rebuildBody(live.id, b.blocks);
      if (!DRY) bodyHashes()[live.id] = b.hash;
      console.log(' ├─ 📝 サイドピークを最新化しました');
    }
  }
  return live;
}

/* =====================================================================
 * 物販情報（会場物販のデジタル注文書・整理券・事前販売）
 *   公式特設サイトの GOODS ページを読み、物販DBに反映する。事前販売の期間は、販売ページを読んでAIで抽出する
 * ===================================================================== */
let _mh = null;
const merchHashes = () => (_mh = _mh || (readMeta().merch || {}));   // 事前販売ページの内容のハッシュ（変わったときだけAIを呼ぶ）
const sha = t => crypto.createHash('sha1').update(String(t)).digest('hex').slice(0, 12);
async function askGemini(prompt) {
  const r = await geminiJson({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.1, responseMimeType: 'application/json', maxOutputTokens: 8192 } });   // 上限には「考えた量」も含まれる
  return r ? r.data : null;
}
let ai = askGemini;
const setAI = f => { ai = f; };

async function grab(page, url) {   // ページを開いて、本文・リンク一覧を取る（「リダイレクト中」のページは、移動先が開くまで待つ）
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1500);
  for (let i = 0; i < 3 && /リダイレクト中/.test(await page.title()); i++) await page.waitForTimeout(2000);
  return page.evaluate(() => ({
    title: document.title, url: location.href,
    text: (document.querySelector('main, article, #main') || document.body).innerText,
    anchors: Array.from(document.querySelectorAll('a')).map(a => ({ text: (a.innerText || '').trim(), alt: (a.querySelector('img') || {}).alt || '', href: a.href || '' })),
    // GOODS欄だけの本文とリンク（通常は #goodsCol。1ページ型のサイトは section#goods、物販専用ページは body#goods）。物販の情報は、ここだけから読む（チケット欄など、ほかの欄の値が混ざらないようにする）
    goodsIds: Array.from(document.querySelectorAll('[id*="goods" i], [class*="goods" i]')).slice(0, 8).map(e => `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}${e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`),   // #goodsCol が無いページの調査用
    // 決まった欄が無くても、物販専用ページ（URLが …/goods/）なら、ページの本文を GOODS欄として読む（メニュー・ヘッダー・フッター・SHAREは除く）
    goods: (() => {
      const pick = el => ({ text: el.innerText || '', anchors: Array.from(el.querySelectorAll('a')).filter(a => !a.closest('header, nav, footer, [class*="menu" i], [id*="menu" i], [class*="share" i], [id*="share" i]')).map(a => ({ text: (a.innerText || '').trim(), alt: (a.querySelector('img') || {}).alt || '', href: a.href || '' })) });
      const el = document.querySelector('#goodsCol') || document.querySelector('section#goods') || (document.body.id === 'goods' ? (document.querySelector('main, article, #main') || document.body) : null);
      if (el) return pick(el);
      // 1ページ型のサイト（トップページの途中に「Goods」の欄がある）。見出しが「Goods／グッズ／物販」の欄を探し、
      // その見出しを1つだけ含む一番外側のかたまりを GOODS欄とする（隣の「Ticket」「Attention」などの欄は入らない）
      const HEAD = 'h1, h2, h3, h4, [class*="ttl" i], [class*="title" i], [class*="heading" i]';
      const labelOf = e => `${e.innerText || ''} ${Array.from(e.querySelectorAll('img')).map(i => i.alt || '').join(' ')} ${e.tagName === 'IMG' ? e.alt || '' : ''}`.replace(/\s+/g, ' ').trim();
      const heads = Array.from(document.querySelectorAll(HEAD)).filter(h => !h.closest('header, nav, footer, [class*="menu" i], [id*="menu" i]') && /^(goods|グッズ|物販)/i.test(labelOf(h)) && labelOf(h).length <= 16);
      for (const h of heads) {
        const same = e => e !== h && e.tagName === h.tagName && e.className === h.className && labelOf(e) !== '';   // 「Ticket」「Attention」など、同じ作りの別の見出し
        let box = h;
        while (box.parentElement && box.parentElement !== document.body && !box.parentElement.matches('main, html') && !Array.from(box.parentElement.querySelectorAll(HEAD)).some(same)) box = box.parentElement;
        if (box !== h && /販売|物販|グッズ|受注|注文/.test(box.innerText || '')) { const g = pick(box); g.section = true; return g; }
      }
      const byId = Array.from(document.querySelectorAll('#goods, section[id*="goods" i], div[id*="goods" i]')).find(e => !e.closest('header, nav, footer') && /販売|物販|グッズ|受注|注文/.test(e.innerText || '') && !/チケット|先行|抽選/.test(e.innerText || ''));
      if (byId) return pick(byId);
      if (/\/goods(\/[^/]*|\.php)?$/i.test(location.pathname)) { const m = document.querySelector('main, article, #main') || document.body, g = pick(m); g.text = Array.from(m.children).filter(c => !c.matches('header, nav, footer') && !/menu|share/i.test(`${c.id} ${c.className}`)).map(c => c.innerText || '').join('\n'); g.whole = true; return g; }
      return null;
    })(),
  }));
}
// 本文が短くても、物販の欄や販売ページへのリンクがあれば「ある」とみなす（バナー1枚だけの物販ページがあるため）
const isNotFound = g => !g || /404|Not Found|見つかりません/i.test(g.title || '') || (String(g.text || '').length < 200 && !(g.goods && (g.goods.anchors.some(a => /asobistore\.jp\/feature\/|qo-kun\.com/.test(a.href)) || /販売|物販|グッズ/.test(g.goods.text))));
/**
 * ツアー（同じ公式サイトを、会場ごとの複数のライブで使う）のときの、このライブの会場名。ツアーでなければ ''
 *   例: 「SideM FBFes長野」「SideM FBFes幕張」→ それぞれ「長野」「幕張」（ほかのライブ名と共通の頭を除いた残り）
 */
function venueKeyOf(title, siblingTitles) {
  if (!siblingTitles.length) return '';
  let n = 0;
  for (const t of siblingTitles) { let i = 0; while (i < title.length && i < t.length && title[i] === t[i]) i++; n = Math.max(n, i); }
  return title.slice(n).replace(/^[\s・｜|]+/, '').trim();
}
// 物販ページのURLに入る会場名（ローマ字）。会場別の物販ページ（…/goods/nagano.php など）を見分けるのに使う
const VENUE_ROMAJI = { 長野: 'nagano', 幕張: 'makuhari', 横浜: 'yokohama', 大阪: 'osaka', 名古屋: 'nagoya', 福岡: 'fukuoka', 東京: 'tokyo', 仙台: 'sendai', 宮城: 'miyagi', 札幌: 'sapporo', 北海道: 'hokkaido', 神戸: 'kobe', 埼玉: 'saitama', 千葉: 'chiba', 福井: 'fukui', 愛知: 'aichi', 広島: 'hiroshima', 静岡: 'shizuoka', 沖縄: 'okinawa', 京都: 'kyoto', 新潟: 'niigata', 石川: 'ishikawa', 金沢: 'kanazawa', 熊本: 'kumamoto', 岡山: 'okayama' };
/**
 * 物販ページがこの会場のものか。true: この会場 / false: ツアーのほかの会場 / null: 会場が分からない（全会場共通のページ）
 *   URLの …/goods/ より後ろに会場名（ローマ字）があればそれで、なければページの題名に会場名があるかで判断する
 */
function venueOf(g, place, others = []) {
  const file = (String(g.url || '').toLowerCase().replace(/[?#].*$/, '').match(/\/goods(\/.*)?$/) || ['', ''])[1] || '';   // サイト名に地名が入っていても間違えないよう、…/goods/ より後ろだけを見る
  const inUrl = Object.entries(VENUE_ROMAJI).find(([, r]) => new RegExp(`[/_-]${r}([._/-]|$)`).test(file));
  if (inUrl) return place.includes(inUrl[0]);
  const t = String(g.title || '');
  if (t.includes(place)) return true;
  if (others.some(o => o && t.includes(o))) return false;
  return null;
}
/** 物販ページの候補URL。live_event/ に加えて、live_events/（xRなど）・va-liv/event/（ヴイアラ）の形も */
function goodsUrlsOf(official) {
  const out = merch.deriveGoodsUrls(official);
  const m = String(official || '').match(/^(https?:\/\/idolmaster-official\.jp\/(?:live_events|va-liv\/event)\/[^/?#]+)/);
  if (m) out.push(`${m[1]}/goods/`);
  return [...new Set(out)];
}

const mKind = p => propText(p.properties['種別']);
const mName = p => propText(p.properties['名称']);
const merchRows = liveId => S.merch.pages.filter(p => relIds(p, S.merch.rel.live).includes(liveId));
const nowJST = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

/** 同じライブの「チケット受付」のURLと期間（整理券との混入チェック用）。受付枠DBのURL列・ライブ行の受付期間・ページ上のチケット欄のURL */
const NOT_TICKET_URL_COLS = ['取得元記事URL', '公式URL', '地図URL', 'アクセスURL', '取得元'];
function ticketInfoOf(live, extraUrls = []) {
  const urls = [...extraUrls], periods = [];
  const grabUrls = page => { for (const [k, p] of Object.entries(page.properties || {})) if (p?.type === 'url' && p.url && !NOT_TICKET_URL_COLS.includes(k)) urls.push(p.url); };
  grabUrls(live);
  const s0 = dateStart(live, '受付期間'), e0 = dateEnd(live, '受付期間');
  if (s0 && e0) periods.push({ start: s0, end: e0 });
  for (const p of S.slot.pages.filter(p => relIds(p, S.slot.rel.live).includes(live.id))) {
    grabUrls(p);
    const s = dateStart(p, '受付開始'), e = dateStart(p, '締切'); if (s && e) periods.push({ start: s, end: e });
  }
  return { urls, periods };
}

/** 物販DBに1件を反映（なければ追加、あれば変わった項目だけ更新）。ロック中の行は触らない */
async function upsertMerch(live, item, sourceUrl, opts = {}) {   // item は、整理券のとき書き換えるため let 相当で扱う
  item = { ...item };
  const mm = S.merch.meta, liveTitle = titleOf(live, S.live.meta);
  const rows = merchRows(live.id).filter(p => mKind(p) === item.kind);
  const byUrl = () => (item.url ? rows.find(p => propText(p.properties['URL']) === item.url) : null);
  const byName = () => rows.find(p => merch.sameName(mName(p), item.name));
  let row = opts.rowHint || null;
  if (!row) row = item.kind !== '事前販売' ? (rows[0] || null) : (opts.order === 'name' ? (byName() || null) : (byUrl() || byName() || null));
  // 会場物販・整理券は1ライブに1行。同じ種別の行のどれかがロック中なら、その種別は触らない（ロックしていない重複行に書いてしまうのを防ぐ）
  if (item.kind !== '事前販売' && rows.some(isLocked)) return;
  if (row && isLocked(row)) return;
  // 整理券は、書き込む前に、チケット受付の値との照合をする（混入の疑いがあれば書かない。補完もしない）
  if (item.kind === '整理券') {
    (item.missing || []).forEach(k => warn(`${liveTitle}｜整理券: 公式の物販整理券受付の欄に「${k}」が見つかりませんでした。空欄のままにします（他の値で補いません）`));
    const g = merch.guardSeiriken(item, ticketInfoOf(live, opts.ticketUrls), sameDate);
    g.notes.forEach(n => warn(`${liveTitle}｜${n}`));
    if (!g.item) return;
    item = g.item;
    if (!item.url && !item.start && !item.end && !item.lottery) return;
  }
  const start = toNotionDate(item.start), end = toNotionDate(item.end), lot = toNotionDate(item.lottery);
  const label = item.kind === '事前販売' ? ` ${item.name}` : '';
  if (!row) {
    const props = {};
    put(mm, props, titleName(mm), `${liveTitle}｜${item.kind}${label}`); put(mm, props, S.merch.rel.live, [live.id]);
    put(mm, props, '種別', item.kind); put(mm, props, '名称', item.name || item.kind); put(mm, props, 'URL', item.url || '');
    if (start) put(mm, props, '開始', start); if (end) put(mm, props, '締切', end); if (lot) put(mm, props, '当落発表', lot);
    if (item.dates) put(mm, props, '物販日時', item.dates); if (item.place) put(mm, props, '場所', item.place);
    if (item.seiriken) put(mm, props, '整理券の時間帯', item.seiriken); if (item.free) put(mm, props, 'フリーの時間帯', item.free);
    put(mm, props, '取得元', sourceUrl || ''); put(mm, props, '最終自動更新', new Date().toISOString());
    const pg = await W.create({ parent: { database_id: S.merch.id }, properties: props });
    if (!pg.__dry) replacePage(S.merch, pg);
    console.log(` ├─ 🛍 物販を追加: ${liveTitle}｜${item.kind}${label}`);
    news.push(`🛍 新しい物販情報: ${liveTitle}｜${item.kind}${label}${start || end ? `\n　${fmtJ(start) || ''}${end ? ` 〜 ${fmtJ(end)}` : ' 〜'}` : ''}${item.url ? `\n　${item.url}` : ''}`);
    return;
  }
  const props = {}, changes = [];
  if (item.url && item.url !== propText(row.properties['URL']) && put(mm, props, 'URL', item.url)) changes.push('URL');
  if (start && !sameDate(start, dateStart(row, '開始')) && put(mm, props, '開始', start)) changes.push('開始');
  if (end && !sameDate(end, dateStart(row, '締切')) && put(mm, props, '締切', end)) changes.push('締切');
  if (lot && !sameDate(lot, dateStart(row, '当落発表')) && put(mm, props, '当落発表', lot)) changes.push('当落発表');
  if (item.dates && item.dates !== propText(row.properties['物販日時']) && put(mm, props, '物販日時', item.dates)) changes.push('物販日時');
  if (item.place && item.place !== propText(row.properties['場所']) && put(mm, props, '場所', item.place)) changes.push('場所');
  if (item.seiriken && item.seiriken !== propText(row.properties['整理券の時間帯']) && put(mm, props, '整理券の時間帯', item.seiriken)) changes.push('整理券の時間帯');
  if (item.free && item.free !== propText(row.properties['フリーの時間帯']) && put(mm, props, 'フリーの時間帯', item.free)) changes.push('フリーの時間帯');
  if (!changes.length) return;
  put(mm, props, '取得元', sourceUrl || ''); put(mm, props, '最終自動更新', new Date().toISOString());
  const u = await W.update({ page_id: row.id, properties: props }); if (u) replacePage(S.merch, u);
  console.log(` ├─ 🛍 物販を更新: ${liveTitle}｜${item.kind}${item.kind === '事前販売' ? ` ${mName(row)}` : ''}（${changes.join('・')}）`);
  news.push(`🔄 物販の情報が変わりました: ${liveTitle}｜${item.kind}${item.kind === '事前販売' ? ` ${mName(row)}` : ''}（${changes.join('・')}）${end ? `\n　締切 ${fmtJ(end)}` : ''}${item.url ? `\n　${item.url}` : ''}`);
}

/** これからのライブの公式GOODSページを読んで、デジタル注文書・整理券・事前販売リンクを反映する */
async function scrapeMerch(page) {
  if (!S.merch) return;
  const today = nowJST();
  for (const live of S.live.pages) {
    const title = titleOf(live, S.live.meta);
    if (!title) continue;
    const end = (dateEnd(live, 'ライブ開催日') || dateStart(live, 'ライブ開催日')).slice(0, 10);
    if (end && end < today) continue;   // 終わったライブは見ない
    const official = propText(live.properties['公式URL']);
    const cands = goodsUrlsOf(official);
    if (!cands.length && !/^https?:\/\/idolmaster-official\.jp\//.test(official)) continue;   // 公式サイト以外は見ない（候補が無くても、公式サイトならメニューから GOODS を探す）
    console.log(`▶ 物販: ${title}`);
    try {
      let g = null;
      for (const u of cands) { try { const x = await grab(page, u); if (!isNotFound(x)) { g = x; break; } } catch (e) { /* 次の候補へ */ } }
      if (!g) {   // 公式ページのナビから GOODS のリンクを探す
        try {
          const home = await grab(page, official), link = merch.pickGoodsLink(home.anchors, official);
          const x = link ? await grab(page, link) : null;
          if (x && !isNotFound(x) && x.goods) g = x;
          else if (home.goods) g = home;   // 1ページ型のサイト: トップページの中の Goods 欄を読む
          else if (x && !isNotFound(x)) g = x;   // これまでどおり（欄が見つからなければ、下で警告する）
        } catch (e) { /* なし */ }
      }
      if (!g) { console.log(' ├─ ⏩ 物販ページが見つかりません'); continue; }
      // ツアーのときは、この会場の物販ページを読む（ほかの会場のページの内容を、このライブに書かないようにする）
      const sibs = S.live.pages.filter(p => p !== live && propText(p.properties['公式URL']) === official).map(p => titleOf(p, S.live.meta)).filter(Boolean);
      const place = venueKeyOf(title, sibs);
      if (place) {
        const others = sibs.map(t => venueKeyOf(t, [title, ...sibs.filter(x => x !== t)])).filter(Boolean);
        const v = venueOf(g, place, others);
        if (v !== true) {
          const r = VENUE_ROMAJI[place];
          const a = (g.anchors || []).find(a => /\/goods\//.test(a.href) && a.href !== g.url && ((a.text || '').includes(place) || (r && a.href.toLowerCase().includes(r))));
          let y = null;
          if (a) { try { y = await grab(page, a.href); } catch (e) { /* なし */ } }
          if (y && !isNotFound(y) && venueOf(y, place, others) !== false) g = y;
          else if (v === false) { console.log(` ├─ ⏩ ${place}公演の物販ページはまだありません（ツアーのほかの会場のページだけでした: ${g.url}）`); continue; }
        }
      }
      if (!g.goods) { warn(`${title}: 物販ページに GOODS欄（#goodsCol）が見つかりませんでした。ほかの欄の値が混ざるのを防ぐため、このライブの物販は更新しません（${g.url}）${g.goodsIds?.length ? ` ページ内のgoods系の要素: ${g.goodsIds.join(' , ')}` : ' ページ内にgoods系の要素は見つかりませんでした'}`); continue; }
      const year = Number(dateStart(live, 'ライブ開催日').slice(0, 4)) || new Date().getFullYear();
      const dig = merch.extractDigitalOrder(g.goods.anchors), onsite = merch.extractOnsite(g.goods.text);
      if (dig || onsite) await upsertMerch(live, { kind: '会場物販', name: '会場物販', url: dig, dates: onsite?.dates || '', place: onsite?.place || '', seiriken: onsite?.seiriken || '', free: onsite?.free || '' }, g.url);
      const sei = merch.extractSeiriken(g.goods.text, year);
      // ページのGOODS欄より外にある「受付URL」（チケット欄のもの）は、混入チェック用の「チケットのURL」として渡す
      const whole = g.text.indexOf(g.goods.text) >= 0;   // GOODS欄が全文の一部として切り出せるなら、その外側だけを見る（切り出せないときは、GOODS欄内にも出るURLを除く）
      const outside = whole ? g.text.split(g.goods.text).join('\n') : g.text;
      const inGoods = whole ? new Set() : new Set([...g.goods.text.matchAll(/https?:\/\/[^\s)\]]+/g)].map(m => merch.urlKey(m[0])));
      const ticketUrls = [...outside.matchAll(/受付URL\s*(https?:\/\/[^\s)\]]+)/g)].map(m => m[1]).filter(u => !inGoods.has(merch.urlKey(u)));
      if (sei) await upsertMerch(live, sei, g.url, { ticketUrls });
      else if (/整理券/.test(g.goods.text) && !/物販整理券/.test(g.goods.text)) console.log(' ├─ ℹ️ 「物販整理券受付」の欄がありません（整理券の情報は更新しません）');
      for (const pl of merch.extractPresaleLinks(g.goods.anchors)) await upsertMerch(live, pl, g.url, { order: 'url' });
    } catch (e) { warn(`「${title}」の物販情報の取得に失敗: ${e.message}`); }
    await sleep(Number(process.env.MERCH_GAP_MS ?? 800));
  }
}

/** ライブの特設サイトの名前（URLの live_event/○○/ の○○）。ニュースのリンクとライブを結びつけるのに使う */
const siteSlugOf = u => ((String(u || '').match(/idolmaster-official\.jp\/(?:live_events?|va-liv\/event)\/([^/?#]+)/i) || [])[1] || '').toLowerCase();
/** グッズのニュース記事から、事前販売ページ（アソビストア）のリンクを拾う（AIは使わない）。
 *   GOODSページの作りが変わって読めなかったときの予備。記事が「登録済みで、まだ終わっていないライブ」の特設サイトを1つだけ指しているときに限る */
async function presaleFromNews(page, article, upsert = upsertMerch) {
  if (!S.merch) return 0;
  await page.goto(article.url, { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(1500);
  const as = await page.evaluate(() => Array.from((document.querySelector('main, article, .news-detail, #main') || document.body).querySelectorAll('a')).map(a => ({ text: (a.innerText || '').trim(), alt: (a.querySelector('img') || {}).alt || '', href: a.href || '' })));
  const links = merch.extractPresaleLinks(as); if (!links.length) return 0;
  const slugs = new Set(as.map(a => siteSlugOf(a.href)).filter(Boolean)), today = nowJST();
  const lives = S.live.pages.filter(p => { const sl = siteSlugOf(propText(p.properties['公式URL'])); if (!sl || !slugs.has(sl)) return false; const end = (dateEnd(p, 'ライブ開催日') || dateStart(p, 'ライブ開催日')).slice(0, 10); return !end || end >= today; });
  if (lives.length !== 1) { if (lives.length > 1) console.log(` ├─ ℹ️ グッズの記事が複数のライブ（${lives.map(l => titleOf(l, S.live.meta)).join('・')}）を指しているため、事前販売は記事からは登録しません`); return 0; }
  console.log(` ├─ 🛍 グッズの記事から、事前販売のリンクを見つけました（${titleOf(lives[0], S.live.meta)}）`);
  for (const pl of links) await upsert(lives[0], pl, article.url, { order: 'url' });
  return links.length;
}
/** 事前販売ページ（アソビストア等）を読んで、販売の回と受付期間をAIで抽出する（ページの内容が変わったときだけ） */
async function enrichPresale(page) {
  if (!S.merch) return;
  const mh = merchHashes(), today = nowJST();
  const rows = S.merch.pages.filter(p => mKind(p) === '事前販売' && propText(p.properties['URL']) && !isLocked(p));
  const seen = new Set();
  for (const row of rows) {
    const url = propText(row.properties['URL']);   // 回が終わっていても、ライブがこれからなら見に行く（同じページに「追加販売」が後から載ることがあるため）
    const liveId = relIds(row, S.merch.rel.live)[0], live = S.live.pages.find(p => p.id === liveId);
    if (!live) continue;
    const le = (dateEnd(live, 'ライブ開催日') || dateStart(live, 'ライブ開催日')).slice(0, 10);
    if (le && le < today) continue;
    if (seen.has(url)) continue; seen.add(url);
    try {
      const g = await grab(page, url);
      if (isNotFound(g)) { console.log(` ├─ ⏩ 事前販売ページを読めませんでした: ${titleOf(live, S.live.meta)}`); continue; }
      const h = sha(merch.squash(g.text));
      if (mh[url] === h) continue;   // 内容が変わっていない → AIを呼ばない
      const data = await ai(merch.buildPresalePrompt(titleOf(live, S.live.meta), g.text));
      if (!data) { console.log(' ├─ ⚠️ 事前販売の期間をAIで読み取れませんでした。次回に再試行します'); continue; }
      const rounds = merch.cleanRounds(data);
      const same = rows.filter(p => propText(p.properties['URL']) === url && relIds(p, S.merch.rel.live)[0] === liveId);
      for (const rd of rounds) await upsertMerch(live, { kind: '事前販売', name: rd.name, url, start: rd.start, end: rd.end }, url, { order: 'name', rowHint: rounds.length === 1 && same.length === 1 ? same[0] : null });
      mh[url] = h;
      await sleep(Number(process.env.AI_GAP_MS ?? 6000));
    } catch (e) { warn(`事前販売ページの取得に失敗: ${e.message}`); }
  }
}

/* =====================================================================
 * 取得ログ
 * ===================================================================== */
function logIndex() {
  const m = new Map();
  for (const p of S.log.pages) { const url = propText(p.properties[titleName(S.log.meta)]); if (url) m.set(url, p); }
  return m;
}
async function recordLog(url, title, verdict, live) {
  const lm = S.log.meta, existing = logIndex().get(url), props = {};
  put(lm, props, '判定', verdict); put(lm, props, '取得日', new Date().toISOString().slice(0, 10)); put(lm, props, '再処理', false);
  if (live) { if (lm.properties['ライブ']?.type === 'rich_text') put(lm, props, 'ライブ', propText(live.properties[titleName(S.live.meta)])); put(lm, props, S.log.rel.live, [live.id]); }
  if (existing) { const u = await W.update({ page_id: existing.id, properties: props }); if (u) replacePage(S.log, u); }
  else { put(lm, props, titleName(lm), url); const pg = await W.create({ parent: { database_id: S.log.id }, properties: props });
    replacePage(S.log, pg.__dry ? { id: pg.id, properties: { [titleName(lm)]: { type: 'title', title: [{ plain_text: url }] }, '再処理': { type: 'checkbox', checkbox: false } } } : pg); }
}
function isProcessed(url) {
  const p = logIndex().get(url);
  if (p) return !isOn(p.properties['再処理']) && ['対象', '非対象'].includes(propText(p.properties['判定']));
  // 旧方式（ライブ行の「処理済みURL」）の記録も引き続き有効にする
  return S.live.pages.some(l => (propText(l.properties['処理済みURL']) || '').split(',').map(u => u.trim()).includes(url));
}

/* =====================================================================
 * events.json の生成（4つのDBから）
 * ===================================================================== */
const merchKindRank = k => { const i = merch.KIND_ORDER.indexOf(k); return i < 0 ? 99 : i; };
function buildEvents({ live, slot, sched, merch: mdb }, now = Date.now()) {
  const out = [], issues = [];
  const mRel = mdb ? relName(mdb.meta, 'ライブ') : null;
  const slotRel = relName(slot.meta, 'ライブ'), schedRel = relName(sched.meta, 'ライブ');
  const lt = titleName(live.meta);
  const mapOwners = new Map();
  for (const page of live.pages) {
    const title = propText(page.properties[lt]);
    if (!title) continue;
    const g = n => propText(page.properties[n]);
    let slots = slot.pages.filter(p => relIds(p, slotRel).includes(page.id)).map(p => {
      const name = propText(p.properties['枠名']) || propText(p.properties[titleName(slot.meta)]).split('｜').slice(1).join('｜');
      return { name, kind: propText(p.properties['種別']) || (/先着/.test(name) ? '先着' : '抽選'), start: dateStart(p, '受付開始'), end: dateStart(p, '締切'), lottery: dateStart(p, '当落発表日'), created: p.created_time || '' };
    });
    if (!slots.length) {   // 受付枠DBに行がないライブ（旧方式で登録されたもの）は、ライブ行の旧列から補って表示する
      const tier = propText(page.properties['受付枠']), st = dateStart(page, '受付期間'), en = dateEnd(page, '受付期間');
      if (tier || st) slots.push({ name: tier, kind: /先着/.test(tier) ? '先着' : '抽選', start: st, end: en, lottery: dateStart(page, '当落発表日') });
    }
    // 締切の書かれていない枠（当日券など）は、公演日程から締切を補って判定する（withImpliedEnd）
    slots = withImpliedEnd(slots, page, sched.pages.filter(p => relIds(p, schedRel).includes(page.id)));
    const cur = pickCurrent(slots, now);
    const lotEff = effectiveLottery(page, cur, slots);
    if (lotEff.source === 'live') issues.push(`${title}: 当落発表日（${lotEff.value.slice(0, 10)}）が、ライブ行にだけ入力されています。受付枠DBの「${cur.name}」の行の「当落発表日」にも入力してください（今回はライブ行の値を使って表示します）`);
    const special = isOn(page.properties['特別カラー']);
    const ds = dateStart(page, 'ライブ開催日').slice(0, 10), de = (dateEnd(page, 'ライブ開催日') || ds).slice(0, 10);
    const rawSched = sched.pages.filter(p => relIds(p, schedRel).includes(page.id))
      .sort((a, b) => (a.properties['順番']?.number ?? 99) - (b.properties['順番']?.number ?? 99))
      .map(p => {
        const key = propText(p.properties['Day']);
        const c = composeSchedLabel(key, p);   // 表示ラベルに時刻がなければ、開演日時・開場時刻の列から組み立てる（Pages は「:」より前を公演キーにする）
        return { id: p.id, key, label: c.label, name: c.name, castNames: cleanCastList(propText(p.properties['出演者']).split(',')), noPenlight: propText(p.properties['ペンライト対象外']), setlistUrl: propText(p.properties['セトリURL']) };
      });
    // 日付だけの古い行（時刻も公演名もない）が、同じ日の時刻つきの行と並んでいるときは、古い行を出さない（公演が重複して見えるため）
    const dateOf = r => (parseLabelDate(r.label, ds) || {}).date;
    for (let k = rawSched.length - 1; k >= 0; k--) {
      const r = rawSched[k], d = dateOf(r);
      if (d && !/開演/.test(r.label) && !r.name && !r.setlistUrl && rawSched.some((o, j) => j !== k && /開演/.test(o.label) && dateOf(o) === d)) { issues.push(`${title} / ${r.key}: 日付だけの古い公演行です（同じ日に時刻つきの公演行があります）。公演日程DBで削除してください`); rawSched.splice(k, 1); }
    }
    const schedules = normalizeScheduleKeys(rawSched, ds).map(x => ({ id: x.id, label: x.label, ...(x.title ? { title: x.title } : {}), ...(x.name ? { name: x.name } : {}), ...(x.setlistUrl ? { setlistUrl: x.setlistUrl } : {}), castCount: x.castNames.length, castNames: x.castNames, ...penlightFields(penlightCast(x.castNames, x.noPenlight), special, { live: page.id, show: x.id }) }));
    // 検査
    for (const s of schedules) { const d = parseLabelDate(s.label, ds); if (d && ds && (Date.parse(d.date) < Date.parse(ds) - 864e5 || Date.parse(d.date) > Date.parse(de) + 864e5)) issues.push(`${title} / ${dkey(s.label)}: 公演日(${d.date})がライブ開催日(${ds}〜${de})の範囲外`); }
    if (!g('会場')) issues.push(`${title}: 会場が未入力です`);
    const mapUrl = g('地図URL'), venue = g('会場');
    if (mapUrl) { const o = mapOwners.get(mapUrl); if (o && o !== venue) issues.push(`${title}: 地図URLが「${o}」と同じです（会場が違うのにURLが同一）`); else mapOwners.set(mapUrl, venue); }
    out.push({
      id: page.id, icon: page.icon?.type === 'emoji' ? page.icon.emoji : '🎤', title,
      brands: (page.properties['ブランド']?.multi_select || []).map(o => o.name),
      phase: cur?.name || '', phaseKind: cur?.kind || '',
      applyStartDate: cur?.start || '', deadline: cur?.end || '', lotteryDate: (lotEff.value || '').slice(0, 10),
      slots: slots.map(s => ({ name: s.name, kind: s.kind, start: s.start, end: s.end, lottery: (s === cur ? lotEff.value : s.lottery).slice(0, 10) })),
      eventDateStart: ds, eventDateEnd: de,
      officialUrl: g('公式URL'), venue, ...(g('都道府県') ? { prefecture: g('都道府県') } : {}), mapUrl, accessUrl: g('アクセスURL'), nearestStation: g('最寄り駅'),
      isSpecialColor: special, isXR: isXRLive(page, title, slots.map(s => s.name)), schedules,
      merch: !mdb ? [] : mdb.pages.filter(p => relIds(p, mRel).includes(page.id)).map(p => ({
        kind: propText(p.properties['種別']), name: propText(p.properties['名称']), url: propText(p.properties['URL']),
        start: dateStart(p, '開始'), end: dateStart(p, '締切'), lottery: dateStart(p, '当落発表'),
        dates: propText(p.properties['物販日時']), place: propText(p.properties['場所']),
        seiriken: propText(p.properties['整理券の時間帯']), free: propText(p.properties['フリーの時間帯']) }))
        .filter(x => x.kind && (x.url || x.dates))
        .sort((a, b) => (merchKindRank(a.kind) - merchKindRank(b.kind)) || String(a.start).localeCompare(String(b.start))),
    });
  }
  out.sort((a, b) => (a.eventDateStart || a.deadline || '9999').localeCompare(b.eventDateStart || b.deadline || '9999'));
  return { events: out, issues };
}
async function syncEventsJson() {
  console.log('\n🌐 Notionの4つのDBから events.json を生成中...');
  await loadAll();   // 最新の状態を読み直す
  await adoptManualDeadlines();   // ライブ行だけに手で入力された締切を、受付枠DBに写してから作る（写さないと、下の refreshLiveViews で消える）
  const { events, issues } = buildEvents(S);
  issues.forEach(warn);
  await refreshLiveViews();   // ライブ行の一覧表示用の列・サイドピークも、DBの今の内容に合わせる
  // ペンライト設定URLには、スプシ（カラーデータ）にいる名前だけを入れる（アイマス外のゲスト・スプシ未登録の名前は自動で外す）
  const known = await penlightCheck.knownChecker();
  if (known) {
    const removed = [];
    for (const ev of events) for (const sc of ev.schedules) {
      const names = sc.penlightNames || [], keep = names.filter(known);   // URLは途中で切れていることがあるので、名前の一覧のほうを使う
      if (keep.length === names.length) continue;
      Object.assign(sc, penlightFields(keep, ev.isSpecialColor, { live: ev.id, show: sc.id }));
      removed.push(`${ev.title} / ${dkey(sc.label)}: ${names.filter(n => !known(n)).join('、')}`);
    }
    console.log(removed.length ? ` ├─ 🪄 ペンライト: スプシにない名前を、設定URLから外しました\n${removed.map(r => ` │    ${r}`).join('\n')}` : ' ├─ 🪄 ペンライト: 出演者は、すべてスプシにいました');
  } else console.log(' ├─ ℹ️ ペンライトのカラーデータを読めなかったため、出演者の絞り込みは今回スキップしました（これまで通りの設定URLのまま）');
  if (DRY) { console.log(`   [DRY] events.json は作りません（${events.length}件分を生成できました）`); return { warnChanged: false, aiChanged: false, aiRecovered: false }; }
  fs.writeFileSync(path.join(__dirname, 'events.json'), JSON.stringify(events, null, 2), 'utf8');
  const warnHash = warns.length ? crypto.createHash('sha1').update(warns.join('\n')).digest('hex').slice(0, 12) : '';
  const prev = readMeta().warnHash || '';
  const prevAi = readMeta().aiHash || '';
  // 今回AIを1度も使わなかった（記録も変わらない）ときは、前回の記録を残す（「復旧」を、取り込めていないのに知らせないため）
  const aiHash = buildAiReport().length ? crypto.createHash('sha1').update(aiReport.join('\n')).digest('hex').slice(0, 12) : (aiState.ok > 0 ? '' : prevAi);
  fs.writeFileSync(META_PATH, JSON.stringify({ checkedAt: new Date().toISOString(), count: events.length, warnHash, aiHash, merch: merchHashes(), bodies: bodyHashes() }, null, 2), 'utf8');
  console.log(`✅ events.json の同期完了！ (全 ${events.length} 件)`);
  return { warnChanged: warns.length > 0 && warnHash !== prev, aiChanged: aiReport.length > 0 && aiHash !== prevAi, aiRecovered: !!prevAi && !aiHash && aiState.ok > 0 };   // 前回と同じ警告なら、通知しない
}

/* =====================================================================
 * AI への依頼文
 * ===================================================================== */
function buildPrompt(existingNames, links, text) {
  return `以下のテキストおよびページ内リンク一覧からイベント情報を抽出し、指定されたJSONフォーマットのみを出力してください。Markdownブロックは不要です。

【最重要①：複数公演（ツアー・別都市・別週末）の分割ルール】
・もし1つの記事内に「名古屋公演（1/30〜1/31）」と「東京公演（3/21〜3/22）」のように、日程が離れた複数の公演が含まれている場合は、必ず公演ごとに別々の要素として "events" 配列に分割して出力してください。

【最重要②：略称（short_name）の命名ルール】
現在データベースには以下のライブが登録されています。
${existingNames}
・既存リストと同じ公演であれば、表記揺れを防ぐため "short_name" は上記リストにある略称と一字一句一致させてください。
・複合イベントやナンバリングライブの場合は、"short_name" に『PM』を入れず『ヴイアラ3rd名古屋』のようにスッキリ命名してください。

【最重要③：nearest_station（最寄り駅）の記載ルール】
・会場から「距離が一番近い駅」と「多くの参加者が実際に利用する主要ターミナル駅」が異なる場合は必ずその2駅を併記してください。

【最重要④：schedules（各日の詳細スケジュールと出演アイドルの抽出）の記載ルール】
・★もし同じ日に「昼公演」と「夜公演」がある場合は、必ず「昼公演」と「夜公演」で別々のオブジェクトとして2つに分割して出力してください。
・各 "text" は必ず「Day1: 」「Day2 昼公演: 」のように、日付の順番（Day n）と、同じ日に複数あるときは「朝・昼・夕・夜」で始め、半角コロンを付けてください。text には、公演名（サブタイトル）を含めないでください（日付・開場・開演の時刻までにします）。公式に公演名（「第一公演 ～〇〇～」や、「山形愛♡果物愛♡いろんな愛を産地直送♡」のようなサブタイトル）がある場合は、別項目 "name" に、♡・「」・！・～などの記号も含めて、公式の表記のまま入れてください（（）や「」で囲まず、言い換え・省略もしないでください）。公演名がなければ "name" は空文字にしてください。
・声優名やユニット名しか書かれていない場合でも、知識から該当するキャラクター名に変換して出力してください。

【最重要⑤：受付の種類・先着・リセールの扱い・受付開始日】
・"ticket_kind" は、抽選の受付（先行・抽選販売・リセール）なら "抽選"、先着順の販売なら "先着" としてください。
・「一般発売(先着)」や「リセール」の場合、当落発表はないため "result_date_notion" は必ず空文字("")にしてください。
・申込受付には「開始日時」と「締切日時」があります。両方わかる場合は "apply_start_date" と "deadline_date" の両方を出力してください。先着などで開始日時しかわからない場合は "apply_start_date" に開始日時を入れ、"deadline_date" は空文字にしてください。

【抽出フォーマット】
{
  "is_target_live": true,
  "events": [
    {
      "full_official_name": "イベントの正式フルタイトル",
      "short_name": "カレンダー表示用の略称（例: ヴイアラ3rd名古屋）",
      "brands": ["対象ブランド名の配列。選択肢: '765AS', 'デレマス', 'ミリオン', 'シャニマス', 'SideM', '学マス', 'ヴイアラ', '876'"],
      "icon_emoji": "イベント種別に応じた絵文字1文字",
      "is_special_color": false,
      "is_xr": false,
      "live_date": "その公演ブロックの初日の日付（YYYY-MM-DD形式）",
      "live_end_date": "その公演ブロックの最終日の日付（YYYY-MM-DD形式）",
      "official_url": "イベント公式・特設サイトのURL",
      "venues": "会場名のみを簡潔に",
      "nearest_station": "最寄り駅と主要利用駅の所要時間",
      "schedules": [
        { "label": "Day1", "text": "Day1: 1月30日(土) 開場16:30/開演17:30", "name": "公演名（サブタイトル）。なければ空文字", "cast": ["灯里愛夏", "上水流宇宙", "レトラ"] }
      ],
      "ticket_tier": "現在募集している現地チケットの受付名称（「現地チケット」「現地」は付けず、受付の名前だけ。例: 一般販売(先着)、アソビストア一般会員先行）。記事に『アソビストア一般会員先行』『アソビストアプレミアム会員2次先行』のような正式な受付名があれば、それをそのまま使う。『先行販売』『チケット販売』のような総称にはしない",
      "ticket_kind": "抽選 または 先着",
      "apply_start_date": "上記受付の開始日時（'YYYY-MM-DDTHH:mm' または 'YYYY-MM-DD' 形式。不明なら空文字）",
      "deadline_date": "上記受付の最終締切日時（'YYYY-MM-DDTHH:mm' または 'YYYY-MM-DD' 形式。不明なら空文字）",
      "result_date_notion": "上記受付の当落発表日（YYYY-MM-DD形式。不明なら空文字。※先着・リセールは絶対に空文字）"
    }
  ]
}

【厳格な判定ルール】
・is_target_live: 現地開催（リアル会場）があるアイマス関連の単独音楽ライブ、xRライブ、コンサート、PM、ファンミ、オーケストラであれば true。「遊園地等のコラボ」「上映会」「配信のみ」「外部フェス出展」は false。
・is_xr: 「xR LIVE」「XRライブ」など、XR（クロスリアリティ）形式の公演であることが明記されていれば true。通常の会場ライブや、配信のみ・VR配信は false。
・is_special_color: シャイニーカラーズの「REFRAC7IONS」シリーズ等、特別カラー編成であることが明記されている特殊な公演のみ true。

【ページ内の主なリンク一覧】
${links}

【本文テキスト】
${text.substring(0, 12000)}`;
}

/* =====================================================================
 * メイン処理
 * ===================================================================== */
async function syncOnly() {
  console.log('🔄 同期のみモード（公式サイト・AIは使いません。Notionの現在の内容から events.json を作り直します）');
  const prevWarn = readMeta().warnHash || '';
  try { await syncEventsJson(); } catch (err) { console.error('⚠️ Notionからの同期に失敗しました:', err.message); process.exitCode = 1; return; }   // 内部でNotionを読み込む
  // 通知していない警告を、次の通常実行で「新しい警告」として通知できるよう、警告の記録は前回のまま残す
  if (!DRY) { try { fs.writeFileSync(META_PATH, JSON.stringify({ ...readMeta(), warnHash: prevWarn }, null, 2), 'utf8'); } catch (e) { /* 失敗しても同期自体は完了している */ } }
  if (warns.length) { console.log(`\n⚠️ 確認が必要な点 (${warns.length}件)`); warns.forEach(w => console.log(' - ' + w)); }
}
async function run() {
  if (SYNC_ONLY) return syncOnly();
  const { chromium } = require('playwright');   // テスト時に不要なため、ここで読み込む
  console.log(`🚀 アイマスチケットチェッカー起動（新構成版${DRY ? ' / ドライラン' : ''}${MAX < Infinity ? ` / 最大${MAX}件` : ''}）`);
  console.log('Notionの既存データを読み込み中...');
  try { await loadAll(); } catch (err) { console.error('⚠️ Notionの初期読み込みに失敗しました:', err.message); process.exitCode = 1; return; }
  console.log(` ├─ ライブ ${S.live.pages.length}件 / 受付枠 ${S.slot.pages.length}件 / 公演日程 ${S.sched.pages.length}件 / 取得ログ ${S.log.pages.length}件`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  let processed = 0, handled = 0;
  try {
    console.log('ニュース一覧にアクセス中...');
    await page.goto('https://idolmaster-official.jp/news?category=live-event', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(3000);
    const links = await page.$$eval('a', as => as.map(a => ({ url: a.href ? a.href.trim() : '', title: a.innerText ? a.innerText.trim() : '' }))
      .filter(a => a.url.startsWith('https://idolmaster-official.jp/news/') && !a.url.includes('category') && !a.url.includes('tag') && a.url.length > 38));
    const uniqueUrls = new Map();
    for (const l of links) if (!uniqueUrls.has(l.url)) uniqueUrls.set(l.url, l);
    const articles = Array.from(uniqueUrls.values()).reverse();
    console.log(`抽出対象: ${articles.length}件`);
    if (!articles.length) { warn('公式サイトのニュース一覧から記事を1件も取得できませんでした（サイトの作りが変わった可能性があります）'); process.exitCode = 1; }

    // 取得ログで「再処理」が入っている記事は、ニュース一覧(最新分)に出ていなくても、URLを直接読み込んで再判定する
    const flagged = S.log.pages.filter(p => isOn(p.properties['再処理'])).map(p => propText(p.properties[titleName(S.log.meta)])).filter(u => /^https?:\/\//.test(u));
    const inList = new Set(articles.map(a => a.url));
    const extra = flagged.filter(u => !inList.has(u));
    console.log(` ├─ 再処理の指定: ${flagged.length}件（一覧にない ${extra.length}件は、URLを直接読み込みます）`);
    articles.unshift(...extra.map(u => ({ url: u, title: '' })));

    for (const article of articles) {
      console.log(`\n▶ 対象: ${article.title || article.url}`);
      if (isProcessed(article.url)) { console.log(' ├─ ⏩ スキップ: 取得ログに記録済みの記事です（API消費ゼロ）'); continue; }
      if (handled >= MAX) { console.log(` ├─ ⏹ AIで解析した記事が --max=${MAX} 件に達したため、残りは次回に回します`); break; }
      const title = article.title || '';
      if (/グッズ|Blu-ray|CD|配信|上映会|コラボ|展示|出展/.test(title)) {
        if (/グッズ/.test(title)) { try { await presaleFromNews(page, article); } catch (e) { warn(`グッズの記事の読み込みに失敗（${title}）: ${e.message}`); } }   // チケットの解析はしないが、事前販売のリンクだけ拾う
        console.log(' ├─ ⏩ スキップ: タイトルから対象外と判定');
        await recordLog(article.url, title, '非対象', null); continue;   // AIを使わない判定は --max に数えない
      }
      try { await page.goto(article.url, { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(2000); }
      catch (e) { console.log(` ├─ ⚠️ ページ読み込みスキップ: ${e.message}`); continue; }

      const pageData = await page.evaluate(() => {
        const mainEl = document.querySelector('main, article, .news-detail, #main') || document.body;
        const extracted = Array.from(document.querySelectorAll('a')).map(a => ({ text: (a.innerText || '').trim(), href: a.href || '' }))
          .filter(l => l.href.startsWith('http') && !l.href.includes('/news/') && !l.href.includes('twitter.com') && !l.href.includes('x.com') && !l.href.includes('youtube.com') &&
            (l.href.includes('live_event') || l.href.includes('idolmaster-official.jp') || l.text.includes('特設') || l.text.includes('公式') || l.text.includes('詳細') || l.text.includes('サイト')))
          .map(l => `[${l.text || 'リンク'}](${l.href})`);
        return { text: mainEl ? mainEl.innerText : '', links: Array.from(new Set(extracted)).slice(0, 20).join('\n') };
      });
      const text = pageData.text;
      const hasTicket = /チケット|入場券|プロデューサーシート/.test(text);
      const hasApply = /先行|抽選|一般発売|一般会員|受付/.test(text);
      const hasAdditionalCast = /出演/.test(title) || /追加出演|出演者追加|追加キャスト/.test(text);
      if (!((hasTicket && hasApply) || hasAdditionalCast)) {
        console.log(' ├─ ⏩ スキップ: チケット申込または追加出演者の決定的なキーワードなし');
        await recordLog(article.url, title, '非対象', null); continue;   // AIを使わない判定は --max に数えない
      }

      console.log(' ├─ 🎯 新着情報を検知！ Geminiに全文解析＆出演者抽出を依頼します...');
      // AIに渡す「登録済みのライブ」は、終わってから60日以内のものだけ（過去のライブまで渡すと、依頼文が長くなり、別のライブと取り違えるおそれがあるため）
      const recentFrom = new Date(Date.now() - 60 * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
      const existingNames = S.live.pages.filter(p => { const e = (dateEnd(p, 'ライブ開催日') || startOf(p)).slice(0, 10); return !e || e >= recentFrom; }).map(p => ({ t: titleOf(p, S.live.meta), d: startOf(p).slice(0, 10) })).filter(x => x.t).map(x => `・略称: "${x.t}" (開催初日: ${x.d || '未定'})`).join('\n') || '（まだ登録なし）';
      if (aiDownStreak >= AI_DOWN_LIMIT) { console.log(' ├─ ⏳ AIが混雑しているため、この記事は次回に回します'); aiState.deferred.push({ url: article.url, title }); continue; }
      let data = null;
      try {
        const gen = await geminiJson({ contents: [{ parts: [{ text: buildPrompt(existingNames, pageData.links, text) }] }],
          safetySettings: ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT'].map(c => ({ category: `HARM_CATEGORY_${c}`, threshold: 'BLOCK_NONE' })),
          // 上限には「考えた量」も含まれる。まとめ記事（複数のライブ×日程×出演者）でも回答が途中で切れないよう、余裕を持たせる
          generationConfig: { temperature: 0.1, responseMimeType: 'application/json', maxOutputTokens: 16384 } }, d => d && typeof d === 'object');
        if (!gen) { console.log(' ├─ ❌ どのモデルでも解析できませんでした。次回に再試行します'); aiState.failed.push({ url: article.url, title }); await recordLog(article.url, title, 'エラー', null); continue; }
        data = gen.data;
        if (gen.fallback) { console.log(` ├─ ✅ 代替モデル（${gen.model}）で解析できました`); aiState.fallback.push({ url: article.url, title, model: gen.model }); }
      } catch (e) { console.log(` ├─ ⚠️ 通信処理エラー: ${e.message}`); continue; }

      const evs = Array.isArray(data?.events) ? data.events : [];
      if (!data || data.is_target_live === false || !evs.length) {
        console.log(' ├─ ⏩ スキップ: AI判定により非対象');
        await recordLog(article.url, title, '非対象', null); handled++;
        await sleep(6000); continue;
      }
      let firstLive = null;
      for (const ev of evs) {
        try { const lv = await applyEvent(ev, { ...article, text }); firstLive = firstLive || lv; processed++; }   // 本文は、出演者名の照らし合わせ（groundCast）に使う
        catch (e) { warn(`「${ev.short_name || ev.full_official_name}」の反映に失敗: ${e.message}`); }
      }
      await recordLog(article.url, title, '対象', firstLive); handled++;
      console.log(' ├─ ⏳ APIレート制限回避のため12秒待機します...');
      await sleep(12000);
    }
    console.log(`\n🎉 全処理完了！ AIで解析した記事: ${handled}件 / 反映したイベント（延べ件数）: ${processed}件`);
    if (S.merch) {   // 物販情報（任意。NOTION_MERCH_DB_ID があるときだけ）
      try { await scrapeMerch(page); await enrichPresale(page); } catch (e) { warn(`物販情報の取得に失敗: ${e.message}`); }
    }
    const synced = await syncEventsJson();
    if (news.length) { await notify(newsMessage()); console.log(`📣 新着を${news.length}件、通知しました`); }
    if (synced?.warnChanged) { await notify(warnMessage()); console.log('📣 確認が必要な点を通知しました'); }
    if (synced?.aiChanged) { await notify(aiMessage()); console.log('📣 AI解析のお知らせを通知しました'); }
    else if (synced?.aiRecovered) { await notify('✅ 前回取得できなかった記事は、すべて取り込めました'); console.log('📣 復旧を通知しました'); }
  } catch (error) {
    console.error('致命的なエラー:', error); process.exitCode = 1;
  } finally {
    await browser.close();
  }
  if (warns.length) { console.log(`\n⚠️ 確認が必要な点 (${warns.length}件)`); warns.forEach(w => console.log(' - ' + w)); }
}

module.exports = { relativeDeadline, adoptManualDeadlines, presaleFromNews, siteSlugOf, goodsUrlsOf, venueKeyOf, venueOf, isGeneratedBlock, geminiJson, pickFallbacks, aiMessage, buildAiReport, aiState, resetAI: () => { aiDownStreak = 0; }, scrapeMerch, enrichPresale, upsertMerch, setAI, merchHashes, news, newsMessage, notify, warnMessage, readMeta, normalizeScheduleKeys, S, loadAll, applyEvent, buildEvents, buildBodyBlocks, pickCurrent, slotState, recordLog, isProcessed, syncEventsJson, syncOnly,
  parseLabelDate, nameFromRemainder, penlightCast, groundCast, isMerchArticle, isXRLive, effectiveLottery, composeSchedLabel, splitDuplicateKeys, enforceShortName, normalizeBrands, buildPenlightUrl, cleanCastList, toNotionDate, put, relName, dkey, warns };
if (require.main === module) run();
