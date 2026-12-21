// api/day.js — Notion 프록시 (goo-healthy / Healthy 9)
// ──────────────────────────────────────────────────────────────────────────
//  GET  /api/day                 → 전체 요약(시즌 1·2, 달력·진행률·식단·기록 통계용)
//  GET  /api/day?date=YYYY-MM-DD → 특정 날짜 상세(속성 + 페이지 본문 운동 체크리스트)
//  PATCH /api/day  { notionId, prop, value }   → DB 속성 1개 저장
//  PATCH /api/day  { notionId, props: {...} }  → DB 속성 여러 개 한 번에 저장 (식단·기록)
//  PATCH /api/day  { blockId, checked }         → 페이지 본문 개별 운동(to_do) 체크 저장
//
//  안전 설계
//   - 운동·식단 체크박스, 한줄메모, 식단·기록 값은 "페이지 속성" PATCH 로만 저장합니다.
//   - 쓸 수 있는 속성과 값의 형식은 아래 PROP_TYPES 화이트리스트로 제한합니다.
//   - 개별 운동 항목은 기존 to_do 블록의 checked 플래그만 PATCH 합니다.
//     (블록을 지우거나 새로 만들지 않으므로 사용자가 노션에 적어둔 내용이 보존됩니다.)
//   - Notion 토큰은 NOTION_TOKEN 환경변수로만 사용하고 응답에 담지 않습니다.
// ──────────────────────────────────────────────────────────────────────────

const NOTION_VERSION = '2022-06-28';
const NOTION_API = 'https://api.notion.com/v1';
// 30일 데일리 운동 체크 DB (환경변수로 덮어쓸 수 있음)
const DB_ID = (process.env.NOTION_DB_ID || '41a0fb7d-31de-8143-a1a7-df5474a9e8ce').trim();

// 쓰기를 허용하는 속성 화이트리스트 (임의 속성 쓰기 방지)
// (테니스 기초연습은 저녁 운동에 통합 — 노션 속성·기존 기록은 그대로 두고 앱에서만 사용 안 함)
const CHECK_PROPS = ['아침 완료', '저녁 완료', '산책 완료', '술 없음', '야식 없음', '단백질 챙김', '자유식'];
const TEXT_PROPS = ['한줄메모', '저녁 식사시간', '저녁 메뉴'];
const SELECT_PROPS = { '저녁 유형': ['건강식', '보통식', '헤비', '술과 안주'] };
const NUMBER_PROPS = ['러닝 km', '러닝 분', '자전거 km', '자전거 분', '수영 분', '풀업 보조 kg'];

// 속성 1개를 Notion PATCH 형식으로 변환 (허용되지 않으면 null)
function toNotionProp(prop, value) {
  if (CHECK_PROPS.includes(prop)) return { checkbox: !!value };
  if (TEXT_PROPS.includes(prop)) {
    const text = String(value ?? '').slice(0, 2000);
    return { rich_text: text ? [{ text: { content: text } }] : [] };
  }
  if (SELECT_PROPS[prop]) {
    if (value === '' || value == null) return { select: null };
    return SELECT_PROPS[prop].includes(value) ? { select: { name: value } } : null;
  }
  if (NUMBER_PROPS.includes(prop)) {
    if (value === '' || value == null) return { number: null };
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 && n <= 1000 ? { number: Math.round(n * 100) / 100 } : null;
  }
  return null;
}

function isAuthorized(req) {
  const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
  const secret = (process.env.DEV_PASSWORD || '').trim();
  return !!secret && token === secret;
}

function notionHeaders() {
  return {
    Authorization: `Bearer ${(process.env.NOTION_TOKEN || '').trim()}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };
}

const plain = (rt) => (rt || []).map((t) => t.plain_text ?? t.text?.content ?? '').join('');
const firstHref = (rt) => (rt || []).map((t) => t.href).find(Boolean) || null;

function propsOf(page) {
  const p = page.properties || {};
  return {
    notionId: page.id,
    pageUrl: page.url,
    title: plain(p['날짜별 운동']?.title),
    date: p['운동일']?.date?.start || '',
    dow: p['요일']?.select?.name || '',
    place: p['장소']?.select?.name || '',
    kind: p['운동종류']?.select?.name || '',
    season: p['시즌']?.select?.name || '',
    // 운동 3종 + 식단 4종 체크박스
    checks: Object.fromEntries(CHECK_PROPS.map((k) => [k, !!p[k]?.checkbox])),
    diet: {
      time: plain(p['저녁 식사시간']?.rich_text),
      type: p['저녁 유형']?.select?.name || '',
      menu: plain(p['저녁 메뉴']?.rich_text),
    },
    records: Object.fromEntries(NUMBER_PROPS.map((k) => [k, p[k]?.number ?? null])),
    memo: plain(p['한줄메모']?.rich_text),
  };
}

async function queryByDate(date) {
  const r = await fetch(`${NOTION_API}/databases/${DB_ID}/query`, {
    method: 'POST',
    headers: notionHeaders(),
    body: JSON.stringify({ filter: { property: '운동일', date: { equals: date } }, page_size: 1 }),
  });
  const data = await r.json();
  if (!r.ok) throw httpError(r.status, data);
  return data.results[0] || null;
}

async function listBlocks(blockId) {
  const out = [];
  let cursor;
  do {
    const url = new URL(`${NOTION_API}/blocks/${blockId}/children`);
    url.searchParams.set('page_size', '100');
    if (cursor) url.searchParams.set('start_cursor', cursor);
    const r = await fetch(url, { headers: notionHeaders() });
    const data = await r.json();
    if (!r.ok) throw httpError(r.status, data);
    out.push(...(data.results || []));
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return out;
}

// 접이식(toggle / 토글 제목) 블록의 자식을 체크항목(items)과 설명줄(lines)로 분리
async function collectChildren(blockId) {
  const children = await listBlocks(blockId);
  const items = [];
  const lines = [];
  for (const c of children) {
    const ct = c.type;
    const crt = c[ct]?.rich_text;
    if (ct === 'to_do') {
      items.push({ id: c.id, text: plain(crt), checked: !!c.to_do?.checked });
    } else {
      const tx = plain(crt);
      if (tx) lines.push((ct.endsWith('list_item') ? '• ' : '') + tx);
    }
  }
  return { items, lines };
}

// 페이지 본문 → 화면에서 바로 그릴 수 있는 구조로 변환
async function parseBody(pageId) {
  const blocks = await listBlocks(pageId);
  const result = { summary: '', guide: null, sections: [] };
  let section = null;
  const push = (s) => { result.sections.push(s); return s; };

  for (const b of blocks) {
    const t = b.type;
    const data = b[t] || {};
    const rt = data.rich_text;

    if (t === 'callout') {
      if (!result.summary) result.summary = plain(rt);
    } else if (t === 'heading_1' || t === 'heading_2' || t === 'heading_3') {
      // 토글(접이식) 제목이면 접이식 섹션으로, 아니면 일반 섹션으로
      if (data.is_toggleable && b.has_children) {
        const { items, lines } = await collectChildren(b.id);
        push({ heading: plain(rt), collapsible: true, items, lines });
        section = null;
      } else {
        section = push({ heading: plain(rt), items: [], lines: [] });
      }
    } else if (t === 'toggle') {
      const { items, lines } = b.has_children ? await collectChildren(b.id) : { items: [], lines: [] };
      push({ heading: plain(rt) || '자세히 보기', collapsible: true, items, lines });
      section = null;
    } else if (t === 'to_do') {
      const item = { id: b.id, text: plain(rt), checked: !!b.to_do?.checked };
      if (!section) section = push({ heading: '', items: [], lines: [] });
      section.items.push(item);
    } else if (t === 'paragraph') {
      const text = plain(rt);
      const href = firstHref(rt);
      if (href && !result.guide) {
        result.guide = { text: text || '📷 기구 사진·사용법 보기', url: href };
      } else if (text && section) {
        section.lines.push(text);
      }
    } else if (t === 'bulleted_list_item' || t === 'numbered_list_item') {
      if (section) section.lines.push('• ' + plain(rt));
    }
  }
  return result;
}

function httpError(status, data) {
  const e = new Error((data && (data.message || data.code)) || `Notion 오류 ${status}`);
  e.status = status;
  e.notion = data;
  return e;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!isAuthorized(req)) return res.status(401).json({ error: '인증이 필요해요.' });
  if (!process.env.NOTION_TOKEN) {
    return res.status(500).json({ error: '서버에 NOTION_TOKEN 이 설정되지 않았어요.' });
  }

  try {
    // ── 특정 날짜 상세 ────────────────────────────────────────────────
    if (req.method === 'GET' && req.query.date) {
      const page = await queryByDate(req.query.date);
      if (!page) return res.status(200).json({ found: false });
      const base = propsOf(page);
      const body = await parseBody(page.id);
      return res.status(200).json({ found: true, ...base, body });
    }

    // ── 전체 요약 (달력 / 진행률 / 식단·기록 통계) ─────────────────────
    if (req.method === 'GET') {
      // Notion 은 한 번에 최대 100개만 주므로, 시즌이 늘어나도 끝까지 이어서 읽음
      const pages = [];
      let cursor;
      do {
        const r = await fetch(`${NOTION_API}/databases/${DB_ID}/query`, {
          method: 'POST',
          headers: notionHeaders(),
          body: JSON.stringify({
            sorts: [{ property: '운동일', direction: 'ascending' }], page_size: 100,
            ...(cursor ? { start_cursor: cursor } : {}),
          }),
        });
        const data = await r.json();
        if (!r.ok) {
          return res.status(r.status).json({
            error: data.message, notion_code: data.code, db_id: DB_ID,
            hint: '통합(integration)이 DB에 공유되어 있는지, NOTION_DB_ID 가 맞는지 확인하세요.',
          });
        }
        pages.push(...(data.results || []));
        cursor = data.has_more ? data.next_cursor : null;
      } while (cursor);
      const days = pages.map((pg) => {
        const b = propsOf(pg);
        return {
          date: b.date, title: b.title, dow: b.dow, place: b.place, kind: b.kind,
          checks: b.checks, records: b.records, dietType: b.diet.type, hasMemo: !!b.memo,
        };
      });
      return res.status(200).json({ days });
    }

    // ── 저장 (PATCH) ─────────────────────────────────────────────────
    if (req.method === 'PATCH') {
      const { notionId, prop, value, props, blockId, checked } = req.body || {};

      // Notion ID 형식만 허용 (URL 경로에 다른 값이 끼어들지 않도록)
      const isId = (s) => /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(String(s || ''));
      if ((blockId && !isId(blockId)) || (notionId && !isId(notionId))) {
        return res.status(400).json({ error: '잘못된 ID 형식이에요.' });
      }

      // 1) 개별 운동 to_do 블록 체크
      if (blockId) {
        const r = await fetch(`${NOTION_API}/blocks/${blockId}`, {
          method: 'PATCH', headers: notionHeaders(),
          body: JSON.stringify({ to_do: { checked: !!checked } }),
        });
        if (!r.ok) { const e = await r.json(); return res.status(r.status).json({ error: e.message }); }
        return res.status(200).json({ ok: true });
      }

      // 2) DB 속성 — { prop, value } 1개 또는 { props: {...} } 여러 개
      const entries = props && typeof props === 'object' ? Object.entries(props) : prop ? [[prop, value]] : [];
      if (!notionId || !entries.length) {
        return res.status(400).json({ error: 'notionId 와 저장할 속성이 필요해요.' });
      }
      if (entries.length > 20) return res.status(400).json({ error: '한 번에 저장할 속성이 너무 많아요.' });

      const properties = {};
      for (const [k, v] of entries) {
        const np = toNotionProp(k, v);
        if (!np) return res.status(400).json({ error: `허용되지 않은 속성이나 값이에요: ${k}` });
        properties[k] = np;
      }

      const r = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: 'PATCH', headers: notionHeaders(),
        body: JSON.stringify({ properties }),
      });
      if (!r.ok) { const e = await r.json(); return res.status(r.status).json({ error: e.message }); }
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
}
