/**
 * Client half of the Rust Guidelines bundle: a sidebar panel that browses the
 * Microsoft Pragmatic Rust Guidelines shipped by the Host half.
 */

window.__ModuleLoader__.load({
  id: 'dsh-rust-guidelines',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'rust-guidelines';
    const API = '/plugins/rust-guidelines/data';
    const HEADERS = { accept: 'application/json', 'x-dsh-rust-guidelines': '1' };
    const STORAGE_KEY = 'dsh-rust-guidelines-reviewed:v1';

    const DICT = {
      en: {
        navLabel: 'Rust Guidelines reference',
        eyebrow: 'Microsoft · Pragmatic Rust Guidelines',
        title: 'Rust Guidelines',
        subtitle: 'Reference companion to the agent policy: 90 rules for idiomatic, pragmatic Rust. Search them, read the reasoning, and keep a review checklist.',
        rulesCount: '{count} rules',
        progress: '{done} of {total} reviewed',
        search: 'Search by ID, title, or text',
        all: 'All',
        copyChecklist: 'Copy checklist',
        copiedChecklist: 'Checklist copied as Markdown.',
        copyId: 'Copy ID',
        copiedId: 'Rule ID copied.',
        copyFailed: 'Clipboard is unavailable.',
        reset: 'Reset progress',
        openDocs: 'Official site',
        openRule: 'Open this rule on the official site',
        why: 'Why',
        loading: 'Loading the guidelines…',
        loadError: 'Could not load the guidelines.',
        retry: 'Retry',
        empty: 'No rules match.',
        emptyHint: 'Try another word or switch the category.',
        selectRule: 'Select a rule to read it.',
        markReviewed: 'Mark as reviewed',
        unmarkReviewed: 'Mark as not reviewed',
        sourceNote: 'Content: Microsoft Pragmatic Rust Guidelines, MIT licensed.',
        noData: 'The guidelines data is empty.',
      },
      ru: {
        navLabel: 'Справочник Rust Guidelines',
        eyebrow: 'Microsoft · Pragmatic Rust Guidelines',
        title: 'Руководства Rust',
        subtitle: 'Справочник-спутник к политике агента: 90 правил идиоматичного и прагматичного Rust. Ищите по ним, читайте обоснования и ведите чек-лист проверки.',
        rulesCount: '{count} правил',
        progress: 'Проверено {done} из {total}',
        search: 'Поиск по ID, названию или тексту',
        all: 'Все',
        copyChecklist: 'Скопировать чек-лист',
        copiedChecklist: 'Чек-лист скопирован в Markdown.',
        copyId: 'Скопировать ID',
        copiedId: 'ID правила скопирован.',
        copyFailed: 'Буфер обмена недоступен.',
        reset: 'Сбросить прогресс',
        openDocs: 'Официальный сайт',
        openRule: 'Открыть правило на официальном сайте',
        why: 'Зачем',
        loading: 'Загружаем руководства…',
        loadError: 'Не удалось загрузить руководства.',
        retry: 'Повторить',
        empty: 'Ничего не найдено.',
        emptyHint: 'Попробуйте другое слово или другую категорию.',
        selectRule: 'Выберите правило, чтобы прочитать его.',
        markReviewed: 'Отметить как проверенное',
        unmarkReviewed: 'Снять отметку',
        sourceNote: 'Источник: Microsoft Pragmatic Rust Guidelines, лицензия MIT.',
        noData: 'Данные руководств пусты.',
      },
    };

    const CSS = `
.rg-page{box-sizing:border-box;height:100%;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;background:var(--dsw-alias-bg-base);}
.rg-head{display:flex;gap:16px;align-items:flex-start;justify-content:space-between;padding:18px 24px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.rg-head-main{min-width:0;display:flex;flex-direction:column;gap:2px;}
.rg-eyebrow{font-size:10.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--dsw-alias-label-secondary);}
.rg-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px;}
.rg-title{margin:0;font-size:18px;font-weight:600;letter-spacing:-0.01em;}
.rg-chip-meta{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;}
.rg-subtitle{margin:4px 0 0;color:var(--dsw-alias-label-secondary);max-width:74ch;}
.rg-progress{display:flex;align-items:center;gap:8px;margin-top:8px;}
.rg-progress-track{width:160px;height:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;flex:none;}
.rg-progress-fill{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .18s ease;}
.rg-progress-text{color:var(--dsw-alias-label-secondary);font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap;}
.rg-head-actions{display:flex;gap:8px;flex:none;flex-wrap:wrap;justify-content:flex-end;}
.rg-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-weight:500;cursor:pointer;text-decoration:none;white-space:nowrap;transition:background .12s,border-color .12s;}
.rg-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.rg-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.rg-btn-quiet{color:var(--dsw-alias-label-secondary);}
.rg-btn-quiet:hover{color:var(--dsw-alias-label-primary);}
.rg-toolbar{display:flex;align-items:center;gap:12px;padding:10px 24px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);}
.rg-search{flex:0 1 280px;min-width:180px;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;outline:none;}
.rg-search::placeholder{color:var(--dsw-alias-label-secondary);}
.rg-search:focus{border-color:var(--dsw-alias-brand-primary);}
.rg-chips{display:flex;flex-wrap:wrap;gap:5px;flex:1;min-width:0;}
.rg-chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;white-space:nowrap;}
.rg-chip:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}
.rg-chip[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);}
.rg-chip-count{opacity:.7;font-variant-numeric:tabular-nums;}
.rg-body{flex:1;min-height:0;display:flex;}
.rg-pane-list{width:330px;flex:none;min-height:0;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l1);}
.rg-list-scroll{flex:1;min-height:0;overflow:auto;padding:6px 8px 16px;}
.rg-group-head{display:flex;align-items:baseline;gap:6px;padding:12px 6px 4px;font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary);}
.rg-group-count{margin-left:auto;font-weight:500;letter-spacing:0;font-variant-numeric:tabular-nums;}
.rg-row{display:flex;align-items:flex-start;gap:2px;border-radius:8px;}
.rg-row:hover{background:var(--dsw-alias-bg-layer-2);}
.rg-row[data-selected="true"]{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2);}
.rg-row-select{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;padding:7px 8px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;}
.rg-row-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;}
.rg-row-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}
.rg-row-title{font-size:12.5px;font-weight:500;overflow-wrap:anywhere;}
.rg-row[data-reviewed="true"] .rg-row-title{opacity:.7;}
.rg-check{flex:none;width:22px;height:22px;margin:5px 4px 0 0;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-bg-base);font-size:11px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;}
.rg-check:hover{border-color:var(--dsw-alias-brand-primary);}
.rg-check[aria-pressed="true"]{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-bg-base);}
.rg-check:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.rg-pane-detail{flex:1;min-width:0;overflow:auto;padding:20px 26px 40px;}
.rg-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;}
.rg-detail-title{margin:0;font-size:16px;font-weight:600;overflow-wrap:anywhere;}
.rg-detail-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px;}
.rg-badge{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;}
.rg-badge-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
.rg-detail-actions{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;}
.rg-why{display:flex;gap:10px;margin:14px 0 16px;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);}
.rg-why-label{flex:none;padding-top:2px;font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary);}
.rg-why-text{color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}
.rg-md{font-size:13px;line-height:1.62;overflow-wrap:anywhere;max-width:78ch;}
.rg-md p{margin:0 0 10px;}
.rg-md h4{margin:18px 0 6px;font-size:13.5px;font-weight:600;}
.rg-md h5,.rg-md h6{margin:14px 0 5px;font-size:13px;font-weight:600;}
.rg-md a{color:var(--dsw-alias-brand-primary);text-decoration:none;}
.rg-md a:hover{text-decoration:underline;}
.rg-md strong{font-weight:600;}
.rg-md .rg-inline-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;padding:1px 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);overflow-wrap:anywhere;}
.rg-md .rg-code{margin:0 0 12px;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);overflow:auto;font-size:11.5px;line-height:1.55;white-space:pre;tab-size:2;}
.rg-md .rg-code code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
.rg-md .rg-list{margin:0 0 10px;padding-left:20px;display:flex;flex-direction:column;gap:4px;}
.rg-md .rg-list .rg-list{margin:4px 0 0;}
.rg-md .rg-box{display:inline-block;width:12px;height:12px;margin-right:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:3px;text-align:center;font-size:9px;line-height:12px;color:var(--dsw-alias-bg-base);vertical-align:1px;}
.rg-md .rg-box-checked{background:var(--dsw-alias-brand-primary);border-color:transparent;}
.rg-md .rg-quote{margin:0 0 12px;padding:8px 12px;border-radius:0 8px 8px 0;border-left:2px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-1);}
.rg-md .rg-quote p:last-child{margin-bottom:0;}
.rg-md .rg-tag{display:inline-flex;align-items:center;height:16px;margin-right:7px;padding:0 5px;border-radius:4px;font-size:9.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;vertical-align:1px;}
.rg-md .rg-tag-tip{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary);border:1px solid var(--dsw-alias-state-success-primary);}
.rg-md .rg-tag-alert{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);border:1px solid var(--dsw-alias-state-warn-primary);}
.rg-md .rg-heading{scroll-margin-top:20px;}
.rg-md .rg-table-wrap{margin:0 0 12px;overflow:auto;}
.rg-md .rg-table{border-collapse:collapse;font-size:12px;}
.rg-md .rg-table th,.rg-md .rg-table td{padding:5px 9px;border:1px solid var(--dsw-alias-border-l1);text-align:left;vertical-align:top;}
.rg-md .rg-table th{background:var(--dsw-alias-bg-layer-2);font-weight:600;}
.rg-md .rg-figure{margin:0 0 12px;}
.rg-md .rg-figure img{display:block;max-width:100%;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:#fff;}
.rg-md .rg-figure figcaption{margin-top:4px;font-size:11px;color:var(--dsw-alias-label-secondary);}
.rg-md .rg-footnotes{margin:0 0 12px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11.5px;color:var(--dsw-alias-label-secondary);}
.rg-md .rg-missing-image{color:var(--dsw-alias-state-error-primary);}
.rg-detail-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:18px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11.5px;}
.rg-empty{display:flex;flex-direction:column;gap:4px;padding:24px 16px;color:var(--dsw-alias-label-secondary);}
.rg-empty strong{color:var(--dsw-alias-label-primary);font-weight:600;}
.rg-center{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:40px 20px;color:var(--dsw-alias-label-secondary);text-align:center;}
.rg-error{display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap;color:var(--dsw-alias-state-error-primary);}
.rg-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:70;padding:9px 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12.5px;box-shadow:0 12px 32px rgba(0,0,0,.35);}
@media (max-width:840px){
  .rg-head{flex-direction:column;padding:14px 16px 10px;}
  .rg-toolbar{padding:10px 16px;}
  .rg-body{flex-direction:column;}
  .rg-pane-list{width:100%;max-height:42%;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1);}
  .rg-pane-detail{padding:16px 16px 32px;}
}
`;

    function fill(text, vars) {
      return Object.keys(vars).reduce((acc, key) => acc.split(`{${key}}`).join(String(vars[key])), text);
    }

    function readReviewed() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        const list = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
      } catch {
        return new Set();
      }
    }

    function saveReviewed(ids) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...ids]));
      } catch {
        /* progress is best effort */
      }
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }

    const IconCheck = () =>
      h('svg', { viewBox: '0 0 16 16', width: 11, height: 11, fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M3 8.5l3.2 3.2L13 4.8' }));

    const IconExternal = () =>
      h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M6 3h7v7M13 3L6.5 9.5M11 12.5V13H3V5h.5' }));

    /** Sidebar icon; `size` and `active` come from the sidebar's panel row. */
    function PanelIcon({ size, active }) {
      const edge = typeof size === 'number' ? size : 18;
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: { opacity: active ? 1 : 0.72, display: 'block' },
        },
        h('rect', { x: 4, y: 3, width: 16, height: 18, rx: 3 }),
        h('path', { d: 'M8 8.2l1.6 1.6L12 7.4M8 13.6l1.6 1.6L12 12.8' }),
        h('path', { d: 'M14.5 9h2M14.5 14.4h2' }),
      );
    }

    function GuidelinesPanel({ t }) {
      const [payload, setPayload] = React.useState(null);
      const [status, setStatus] = React.useState('loading');
      const [error, setError] = React.useState('');
      const [attempt, setAttempt] = React.useState(0);
      const [query, setQuery] = React.useState('');
      const [category, setCategory] = React.useState('all');
      const [selectedId, setSelectedId] = React.useState('');
      const [reviewed, setReviewed] = React.useState(readReviewed);
      const [toast, setToast] = React.useState('');
      const detailRef = React.useRef(null);

      React.useEffect(() => {
        let alive = true;
        setStatus('loading');
        setError('');
        fetch(API, { headers: HEADERS })
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          })
          .then((data) => {
            if (!alive) return;
            setPayload(data);
            setStatus('ready');
            setSelectedId((current) => current || (data.rules && data.rules[0] ? data.rules[0].id : ''));
          })
          .catch((err) => {
            if (!alive) return;
            setError(String((err && err.message) || err));
            setStatus('error');
          });
        return () => {
          alive = false;
        };
      }, [attempt]);

      React.useEffect(() => {
        saveReviewed(reviewed);
      }, [reviewed]);

      React.useEffect(() => {
        if (!toast) return undefined;
        const timer = window.setTimeout(() => setToast(''), 2400);
        return () => window.clearTimeout(timer);
      }, [toast]);

      const indexed = React.useMemo(() => {
        if (!payload || !Array.isArray(payload.rules)) return [];
        return payload.rules.map((rule) =>
          Object.assign({}, rule, { haystack: `${rule.id} ${rule.title} ${rule.why} ${rule.html.replace(/<[^>]*>/g, ' ')}`.toLowerCase() }),
        );
      }, [payload]);

      const categories = payload && Array.isArray(payload.categories) ? payload.categories : [];
      const categoryTitle = React.useMemo(() => {
        const map = new Map(categories.map((entry) => [entry.id, entry.title]));
        return (id) => map.get(id) || id;
      }, [categories]);

      const filtered = React.useMemo(() => {
        const needle = query.trim().toLowerCase();
        return indexed.filter(
          (rule) => (category === 'all' || rule.category === category) && (needle === '' || rule.haystack.includes(needle)),
        );
      }, [indexed, query, category]);

      const grouped = React.useMemo(() => {
        const order = categories.map((entry) => entry.id);
        const groups = new Map();
        for (const rule of filtered) {
          if (!groups.has(rule.category)) groups.set(rule.category, []);
          groups.get(rule.category).push(rule);
        }
        return order.filter((id) => groups.has(id)).map((id) => ({ id, title: categoryTitle(id), rules: groups.get(id) }));
      }, [filtered, categories, categoryTitle]);

      // Follow the list: a rule hidden by the current filter must not keep the
      // detail pane, or the two halves of the page disagree about what is shown.
      const current = filtered.find((rule) => rule.id === selectedId) || filtered[0] || null;
      const total = indexed.length;
      // Only the reviewed IDs that still exist count. The stored set outlives the
      // rules it names, so after a dataset change a plain `reviewed.size` could
      // exceed the number of rules and the progress bar would read 133%.
      const done = indexed.reduce((count, rule) => (reviewed.has(rule.id) ? count + 1 : count), 0);
      const percent = total === 0 ? 0 : Math.round((done / total) * 100);

      React.useEffect(() => {
        if (detailRef.current) detailRef.current.scrollTop = 0;
      }, [current ? current.id : '']);

      function toggleReviewed(id) {
        setReviewed((previous) => {
          const next = new Set(previous);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      }

      function selectRule(id) {
        setSelectedId(id);
      }

      async function copyChecklist() {
        if (!payload) return;
        const lines = [`# ${t('title')} — ${payload.meta.title} v${payload.meta.version}`, ''];
        for (const entry of categories) {
          const list = indexed.filter((rule) => rule.category === entry.id);
          if (list.length === 0) continue;
          lines.push(`## ${entry.title}`, '');
          for (const rule of list) lines.push(`- [${reviewed.has(rule.id) ? 'x' : ' '}] ${rule.title} (${rule.id})`);
          lines.push('');
        }
        const ok = await copyText(lines.join('\n'));
        setToast(ok ? t('copiedChecklist') : t('copyFailed'));
      }

      async function copyRuleId(rule) {
        const ok = await copyText(rule.id);
        setToast(ok ? t('copiedId') : t('copyFailed'));
      }

      function onMarkdownClick(event) {
        const target = event.target && event.target.closest ? event.target.closest('a[data-rule]') : null;
        if (!target) return;
        const id = target.getAttribute('data-rule');
        if (!id) return;
        event.preventDefault();
        selectRule(id);
      }

      function onSearchKeyDown(event) {
        if (event.key === 'Escape') {
          setQuery('');
          return;
        }
        if (event.key === 'Enter' && filtered.length > 0) {
          selectRule(filtered[0].id);
        }
      }

      const header = h(
        'header',
        { className: 'rg-head' },
        h(
          'div',
          { className: 'rg-head-main' },
          h('div', { className: 'rg-eyebrow' }, t('eyebrow')),
          h(
            'div',
            { className: 'rg-title-row' },
            h('h1', { className: 'rg-title' }, t('title')),
            payload ? h('span', { className: 'rg-chip-meta' }, `v${payload.meta.version}`) : null,
            payload ? h('span', { className: 'rg-chip-meta' }, fill(t('rulesCount'), { count: total })) : null,
          ),
          h('p', { className: 'rg-subtitle' }, t('subtitle')),
          payload
            ? h(
                'div',
                { className: 'rg-progress' },
                h('div', { className: 'rg-progress-track' }, h('span', { className: 'rg-progress-fill', style: { width: `${percent}%` } })),
                h('span', { className: 'rg-progress-text' }, fill(t('progress'), { done, total })),
                done > 0 ? h('button', { type: 'button', className: 'rg-btn rg-btn-quiet', style: { height: 22, padding: '0 7px', fontSize: 11 }, onClick: () => setReviewed(new Set()) }, t('reset')) : null,
              )
            : null,
        ),
        h(
          'div',
          { className: 'rg-head-actions' },
          h('button', { type: 'button', className: 'rg-btn', onClick: copyChecklist, disabled: !payload }, t('copyChecklist')),
          payload ? h('a', { className: 'rg-btn', href: payload.meta.source, target: '_blank', rel: 'noreferrer noopener' }, t('openDocs'), h(IconExternal)) : null,
        ),
      );

      if (status === 'loading' && !payload) {
        return h('div', { className: 'rg-page' }, h('style', null, CSS), header, h('div', { className: 'rg-center' }, t('loading')));
      }

      if (status === 'error' && !payload) {
        return h(
          'div',
          { className: 'rg-page' },
          h('style', null, CSS),
          header,
          h(
            'div',
            { className: 'rg-center' },
            h('div', { className: 'rg-error' }, t('loadError'), error ? `(${error})` : ''),
            h('button', { type: 'button', className: 'rg-btn', onClick: () => setAttempt((value) => value + 1) }, t('retry')),
          ),
        );
      }

      // A successful load of an empty document would otherwise render a blank
      // page with no explanation, which is exactly the case where the reader
      // needs one.
      if (status === 'ready' && (!Array.isArray(payload?.rules) || payload.rules.length === 0)) {
        return h(
          'div',
          { className: 'rg-page' },
          h('style', null, CSS),
          header,
          h('div', { className: 'rg-center' }, h('div', { className: 'rg-empty' }, h('strong', null, t('noData')))),
        );
      }

      const toolbar = h(
        'div',
        { className: 'rg-toolbar' },
        h('input', {
          className: 'rg-search',
          type: 'search',
          value: query,
          placeholder: t('search'),
          'aria-label': t('search'),
          spellCheck: false,
          onChange: (event) => setQuery(event.target.value),
          onKeyDown: onSearchKeyDown,
        }),
        h(
          'div',
          { className: 'rg-chips', role: 'group', 'aria-label': t('all') },
          h(
            'button',
            { type: 'button', className: 'rg-chip', 'aria-pressed': category === 'all' ? 'true' : 'false', onClick: () => setCategory('all') },
            t('all'),
            h('span', { className: 'rg-chip-count' }, total),
          ),
          ...categories.map((entry) =>
            h(
              'button',
              {
                key: entry.id,
                type: 'button',
                className: 'rg-chip',
                'aria-pressed': category === entry.id ? 'true' : 'false',
                onClick: () => setCategory(entry.id),
              },
              entry.title,
              h('span', { className: 'rg-chip-count' }, entry.count),
            ),
          ),
        ),
      );

      const list = h(
        'div',
        { className: 'rg-pane-list' },
        h(
          'div',
          { className: 'rg-list-scroll' },
          filtered.length === 0
            ? h('div', { className: 'rg-empty' }, h('strong', null, t('empty')), h('span', null, t('emptyHint')))
            : grouped.map((group) =>
                h(
                  'section',
                  { key: group.id },
                  h('div', { className: 'rg-group-head' }, group.title, h('span', { className: 'rg-group-count' }, group.rules.length)),
                  ...group.rules.map((rule) =>
                    h(
                      'div',
                      { key: rule.id, className: 'rg-row', 'data-selected': current && current.id === rule.id ? 'true' : 'false', 'data-reviewed': reviewed.has(rule.id) ? 'true' : 'false' },
                      h(
                        'button',
                        { type: 'button', className: 'rg-row-select', onClick: () => selectRule(rule.id), 'aria-current': current && current.id === rule.id ? 'true' : undefined },
                        h('span', { className: 'rg-row-id' }, rule.id),
                        h('span', { className: 'rg-row-title' }, rule.title),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'rg-check',
                          'aria-pressed': reviewed.has(rule.id) ? 'true' : 'false',
                          'aria-label': reviewed.has(rule.id) ? t('unmarkReviewed') : t('markReviewed'),
                          title: reviewed.has(rule.id) ? t('unmarkReviewed') : t('markReviewed'),
                          onClick: () => toggleReviewed(rule.id),
                        },
                        reviewed.has(rule.id) ? h(IconCheck) : null,
                      ),
                    ),
                  ),
                ),
              ),
        ),
      );

      const detail = current
        ? h(
            'article',
            { className: 'rg-pane-detail', ref: detailRef },
            h(
              'div',
              { className: 'rg-detail-head' },
              h(
                'div',
                { style: { minWidth: 0 } },
                h('h2', { className: 'rg-detail-title' }, current.title),
                h(
                  'div',
                  { className: 'rg-detail-meta' },
                  h('span', { className: 'rg-badge rg-badge-id' }, current.id),
                  h('span', { className: 'rg-badge' }, categoryTitle(current.category)),
                ),
              ),
              h(
                'div',
                { className: 'rg-detail-actions' },
                h('button', { type: 'button', className: 'rg-btn', onClick: () => copyRuleId(current) }, t('copyId')),
                h('a', { className: 'rg-btn', href: current.url, target: '_blank', rel: 'noreferrer noopener' }, t('openRule'), h(IconExternal)),
              ),
            ),
            h('div', { className: 'rg-why' }, h('span', { className: 'rg-why-label' }, t('why')), h('span', { className: 'rg-why-text' }, current.why)),
            h('div', { className: 'rg-md', onClick: onMarkdownClick, dangerouslySetInnerHTML: { __html: current.html } }),
            h('div', { className: 'rg-detail-foot' }, current.id, '·', payload.meta.license, '·', t('sourceNote')),
          )
        : h('div', { className: 'rg-pane-detail' }, h('div', { className: 'rg-empty' }, h('strong', null, t('selectRule')), filtered.length === 0 ? h('span', null, t('emptyHint')) : null));

      return h(
        'div',
        { className: 'rg-page' },
        h('style', null, CSS),
        header,
        toolbar,
        h('div', { className: 'rg-body' }, list, detail),
        toast ? h('div', { className: 'rg-toast', role: 'status' }, toast) : null,
      );
    }

    const TOOL_CSS = `
.rg-tool{display:flex;flex-direction:column;min-width:0;max-width:100%;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);overflow:hidden;}
.rg-tool-head{display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:7px 10px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;}
.rg-tool-head:disabled{cursor:default;}
.rg-tool-head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;}
.rg-tool-chevron{flex:none;width:12px;font-size:10px;opacity:.65;text-align:center;}
.rg-tool-title{flex:none;font-weight:600;font-size:12.5px;}
.rg-tool-action{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;padding:1px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;opacity:.9;}
.rg-tool-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;opacity:.65;}
.rg-tool-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary);}
.rg-tool-dot[data-state="ok"]{background:#3fb950;}
.rg-tool-dot[data-state="fail"]{background:#f85149;}
.rg-tool-body{margin:0;padding:10px 12px 12px;border-top:1px solid var(--dsw-alias-border-l1);font-size:12.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:360px;overflow:auto;color:var(--dsw-alias-label-primary);}
.rg-tool-body[data-error="true"]{color:#f85149;}
`;

    /**
     * Compact tool card for the wire tool `rust_guidelines`.
     *
     * The slot dispatches keyed by wire name in every phase. Preparing shows a
     * spinner-like dot, dispatch shows the parsed action, and the settled card
     * exposes the rules text on demand. The generic tool renderer stays the
     * fallback for malformed historical calls and for any other tool.
     */
    function RustToolView(props) {
      const t = props.t ?? ((key) => key);
      const block = props.block;
      const phase = props.phase;
      const disclosure = typeof props.useDisclosure === 'function' ? props.useDisclosure() : { expanded: false, toggle: () => {} };
      let action = '';
      try {
        action = String(block?.args?.text?.('action') ?? '').trim().toLowerCase();
      } catch {
        action = '';
      }
      const isResult = phase === 'result';
      const content = isResult && Array.isArray(block.content)
        ? block.content
            .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n')
            .trim()
        : '';
      const error = isResult && (block.isError === true || block.error != null);
      const reason = error && block.error?.reason ? String(block.error.reason) : '';
      const body = content.length > 0 ? content : reason;
      const expandable = isResult && body.length > 0;
      const firstLine = body.split('\n').find((line) => line.trim().length > 0) ?? '';
      const summary = !isResult ? t('loading') : firstLine.replace(/^#+\s*/, '').replace(/^Rust guidelines\s*—\s*/i, '');
      const state = !isResult ? 'pending' : error ? 'fail' : 'ok';
      const expanded = expandable && disclosure.expanded === true;
      const label = `${t('navLabel')}${action ? ` · ${action}` : ''}`;
      return h(
        React.Fragment,
        null,
        h('style', null, TOOL_CSS),
        h(
          'div',
          {
            className: 'rg-tool',
            'data-rust-guidelines-toolview': '',
            'data-action': action,
            'data-phase': phase,
            'data-expanded': expanded ? 'true' : 'false',
          },
          h(
            'button',
            {
              type: 'button',
              className: 'rg-tool-head',
              'aria-label': label,
              'aria-expanded': expandable ? expanded : undefined,
              disabled: !expandable,
              onClick: expandable ? disclosure.toggle : undefined,
            },
            h('span', { className: 'rg-tool-chevron', 'aria-hidden': 'true' }, expandable ? (expanded ? '▾' : '▸') : '•'),
            h('span', { className: 'rg-tool-title' }, t('navLabel')),
            action ? h('code', { className: 'rg-tool-action' }, action) : null,
            h('span', { className: 'rg-tool-summary' }, summary),
            h('span', { className: 'rg-tool-dot', 'data-state': state, 'aria-hidden': 'true' }),
          ),
          expanded ? h('pre', { className: 'rg-tool-body', 'data-error': error ? 'true' : 'false' }, body) : null,
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale;
        if (locale) {
          ctx.effect(() => locale.register(NS, { en: DICT.en, ru: DICT.ru }), 'rust-guidelines: dictionaries');
        }
        const translate =
          locale && typeof locale.bind === 'function'
            ? locale.bind(NS)
            : (key) => (DICT.en[key] === undefined ? key : DICT.en[key]);
        const t = (key) => {
          const value = translate(key);
          return value === undefined || value === null || value === '' ? key : value;
        };

        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'rust-guidelines' }, (props) => h(GuidelinesPanel, Object.assign({}, props, { ctx, t }))),
        );
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'rust-guidelines',
              order: 21,
              label: () => t('navLabel'),
              locale: NS,
            },
            PanelIcon,
          ),
        );
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register(
            { name: 'tool.call.toolview', key: 'rust_guidelines' },
            (props) => h(RustToolView, Object.assign({}, props, { t })),
          ),
        );
      },
    };
  },
});
