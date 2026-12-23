/**
 * dsh-command-menu-search 浏览器半：Ctrl+F 当前会话查找栏 + Cmd/Ctrl+Shift+F 全局搜索大弹窗。
 *
 * 为什么注册在 shell.overlay：这是宿主给出的整帧浮层，独立于各列的滚动容器，
 * 做「像 IDE 那样压在内容上方的查找栏」正是它的用途；换成 conversation 里的槽位
 * 会跟着会话内容一起滚动。
 *
 * Ctrl+F 被拦下来的代价已确认接受：DSH 跑在浏览器里，这个组合原本是页面内查找。
 *
 * 跳转靠宿主自己的两件东西，不自己猜位置：
 *   1. ISession.loadThrough(seq) 把目标消息所在的历史页拉出来；
 *   2. 对话行的 data-chat-turn 属性做最终锚点（工具命中退化成它所在的那一轮）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-command-menu-search',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    /**
     * 查询与上下文共用一个路由，`op` 区分。
     *
     * 宿主半只有一处鉴权围栏；原来两个路径各写一份，改一处忘另一处就是裸奔。
     */
    const ROUTE = '/session-search';

    /**
     * 就地跳转的距离阈值：目标距离「已加载窗口」多远，折算成消息条数。
     *
     * 宿主的会话历史是**分页加载**的（`dsh-api-session-controller`）：
     * 打开会话先加载一页 `HISTORY_PAGE_OPTIONS.maxMessages = 500`，
     * 更早的内容靠 `loadThrough(seq)` 循环拉页，每页 `JUMP_PAGE_OPTIONS` 200–500 条，
     * 且**没有页数上限**；`loadThrough` 只在目标已落在窗口内时（`baseSeq <= seq`）直接返回。
     *
     * 实测本机（会话 56 轮 / 327 条）：
     * - 目标在窗口内：整块跳转 5.2 秒（其中 CPU 阻塞 2.8 秒，与加载无关）
     * - 目标在窗口外：**26.8 秒**，DOM 从 198 涨到 1686 个节点（8.5 倍）
     * - 滚动加载：每页 5–6 秒，且滚到顶会连环触发
     *
     * 所以判据不是「会话总共多大」，而是「目标离窗口多远」——861 轮的会话里跳到
     * 第 855 轮几乎零成本，跳到第 10 轮才是灾难。原先按总轮次一刀切，两头都判错。
     *
     * 取 200：对齐 `JUMP_PAGE_OPTIONS.minMessages`（一页最少 200 条）——超过它
     * 就至少要再拉一页，而实测每页约 6 秒、327 条要拉 2–3 页（26.8 秒 + DOM 8.5 倍）。
     * 取 400 会放行 327 条那条路径，等于没拦。
     *
     * 阈值只是**估算**，所以调用方还要先做一次精确判断：目标元素是否已经渲染在
     * DOM 里（`pickTarget` 命中即零成本，与距离无关）。估算仅在「确实没渲染」时
     * 才用来决定要不要拉页——否则用户滚动加载过后，窗口明明覆盖了目标，却会被
     * 按会话平均密度算出的距离误拦。
     */
    const SMALL_DISTANCE_MSGS = 200;

    /**
     * 命中目标距离会话末尾有多远，折算成消息条数。
     *
     * 用平均值折算：`sessionDocs / sessionTurns` 得每轮消息数，再乘距离的轮数。
     * `turn` 从 1 递增且连续，所以 `sessionTurns - hit.turn` 就是「目标之后还有多少轮」。
     * `sessionTurns` 为 0（旧数据缺字段）时按 0 处理，即不拦——宁可放行也不要误伤。
     */
    function distanceMsgs(hit) {
      const turns = hit.sessionTurns ?? 0;
      if (turns <= 0) return 0;
      const docs = hit.sessionDocs ?? 0;
      const behind = turns - (hit.turn ?? 0);
      return behind > 0 ? behind * (docs / turns) : 0;
    }

    /** 注册到 better-sidebar 的 tab 类型 id。 */
    const TAB_TYPE = 'session-search';
    const MARK_CLASS = 'dsh-fis-mark';
    /** 列表展开状态存在 localStorage：跨会话、跨刷新都保持上次的选择。 */
    const EXPAND_KEY = 'dsh-find-in-sessions:expanded';
    /** 收起时不渲染列表（只留搜索栏），展开时露约 10 行。 */
    const EXPANDED_MAX = 420;

    /**
     * 时间窗口档位。
     *
     * 默认 7 天：实测全部语料里 71.5% 落在 30 天内，所以 30 天这一档几乎等于「全部」；
     * 而 7 天能把常见词的命中压到四分之一上下（光缆 588→83、日志 675→156），
     * 同时不丢上周的工作。1 天/3 天留给「就是刚才那条」的场景。
     */
    const RANGE_KEY = 'dsh-find-in-sessions:range';
    /** 检索对象：正文还是工具输出。两份快照是分开的，切换时重新请求。 */
    const MODE_KEY = 'dsh-find-in-sessions:mode';
    const RANGES = [
      // 标签统一成「数字 + 天」：原来 1 天那档写「今天」，其余是「3 天 / 7 天 / 30 天」，
      // 混着两种说法读起来像两种不同的筛选维度。
      { id: '1d', label: '1天', days: 1 },
      { id: '3d', label: '3 天', days: 3 },
      { id: '7d', label: '7 天', days: 7 },
      { id: '30d', label: '30 天', days: 30 },
      { id: 'all', label: '全部', days: 0 },
    ];
    const DEFAULT_RANGE = '7d';
    const STYLE_ID = 'dsh-find-in-sessions-css';
    const DEBOUNCE_MS = 140;
    const JUMP_TIMEOUT_MS = 9000;

    const STYLE_TEXT = `
::highlight(dsh-fis-match){
  background:#ffd54a;
  color:#1f1f1f;
}
mark.dsh-fis-mark{
  background:#ffd54a;
  color:#1f1f1f;
  border-radius:2px;
  padding:0 1px;
  box-shadow:0 0 0 1px rgba(0,0,0,.15);
}
/* 窄面板里按优先级让位：输入框保底，其余从最不重要的开始收起。
   断点按「收起后 input 能回到 200px 以上」反推，容器是工具栏自身（见 S.bar 的
   containerType）。顺序：角色筛选 → 时间筛选 → 计数 → 展开按钮，
   ↑ ↓ × 与「正文/工具」不让位。
   用 range 语法（width<=）而不是 max-width：宿主 CSS 里就是这种写法，
   同一环境验证过。 */
@container (width<=588px){
  [data-fis="role"]{display:none}
}
@container (width<=526px){
  [data-fis="range"]{display:none}
}
@container (width<=452px){
  [data-fis="count"]{display:none}
}
@container (width<=396px){
  [data-fis="expand"]{display:none}
}
`;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    /**
     * better-sidebar 的服务句柄；没装那个插件时为 null。
     *
     * 不写进 inject：cordis 的声明式依赖在服务缺失时会让整个 apply 不执行，
     * 那样连搜索本身都没了。侧栏只是增强，取不到就退回「跳转」这条旧路径。
     */
    let hostSidebar = null;

    /**
     * 前置插件是否缺失。只在轮询结束、确认拿不到服务时才置 true。
     *
     * 为什么不直接用 `hostSidebar === null` 判断：轮询期间它也是 null，
     * 面板一打开就会误报。三态语义：初值 false 表示「还在检测」，
     * 由 mountSidebarTab 在有了定论之后改写。
     */
    let sidebarMissing = false;

    /**
     * 缺失状态的订阅者。
     *
     * 检测发生在 apply 阶段（React 之外），而提示要显示在 React 面板里，
     * 所以得有一个最小订阅桥把外部状态变化推给组件——模块级变量本身不会触发重渲染。
     */
    const sidebarWatchers = new Set();

    function watchSidebar(fn) {
      sidebarWatchers.add(fn);
      return () => sidebarWatchers.delete(fn);
    }

    function setSidebarMissing(next) {
      if (sidebarMissing === next) return;
      sidebarMissing = next;
      for (const fn of sidebarWatchers) fn(next);
    }

    /** 正则转义：关键词要原样参与高亮切分。 */
    const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    /**
     * 把文本按关键词切成 React 片段，命中处包 mark。
     * 关键词先按长度降序，避免短词把长词切开（`会话` 抢在 `会话搜索` 前面匹配）。
     */
    function highlightText(text, needles) {
      const words = needles.filter((word) => word.length > 0).slice().sort((a, b) => b.length - a.length);
      if (words.length === 0) return text;
      const parts = text.split(new RegExp(`(${words.map(escapeRe).join('|')})`, 'gi'));
      return parts.map((part, index) =>
        index % 2 === 1 ? h('mark', { key: `m${index}`, style: T.mark }, part) : part,
      );
    }

    /** 当前打开的会话 id：宿主把它写在对话容器的 data 属性上，比猜服务快也稳。 */
    function currentSessionId() {
      const withAttr = document.querySelector('[data-conversation-session]');
      const value = withAttr?.getAttribute('data-conversation-session');
      return value && value.length > 0 ? value : null;
    }

    function conversationRoot(sessionId) {
      if (sessionId !== null) {
        const exact = document.querySelector(`[data-conversation-session="${escapeAttr(sessionId)}"]`);
        if (exact !== null) return exact;
      }
      return (
        document.querySelector('[data-slot="conversation.view"]') ??
        document.querySelector('[data-conversation-scroll]')
      );
    }

    function escapeAttr(value) {
      return value.replace(/["\\]/g, '\\$&');
    }

    const HIGHLIGHT_NAME = 'dsh-fis-match';
    const NAV_POLL_MS = 50;
    const CONTENT_WAIT_MS = 1500;
    let navigationVersion = 0;
    let stopHighlight = null;

    function clearMarks() {
      navigationVersion += 1;
      stopHighlight?.();
      stopHighlight = null;
      CSS.highlights?.delete(HIGHLIGHT_NAME);
      // 清理旧版本留下的 mark；新高亮不再改写 React 管理的文本节点。
      for (const mark of document.querySelectorAll('mark.' + MARK_CLASS)) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
        parent.normalize();
      }
    }

    /** Range 跨文本节点匹配，兼容语法高亮把 tool 拆成多个 span 的情况。 */
    function keywordRanges(root, needles) {
      const words = [...new Set(needles.filter(Boolean))].sort((a, b) => b.length - a.length);
      if (words.length === 0 || !root?.isConnected) return [];
      const nodes = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let text = '';
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.parentElement?.closest('script, style, textarea, [hidden], [aria-hidden="true"], [data-disclosure-header]')) continue;
        const value = node.nodeValue ?? '';
        if (!value) continue;
        nodes.push({ node, start: text.length, end: text.length + value.length });
        text += value;
      }
      const pattern = new RegExp(words.map(escapeRe).join('|'), 'gi');
      const ranges = [];
      let index = 0;
      for (const match of text.matchAll(pattern)) {
        const start = match.index, end = start + match[0].length;
        while (index < nodes.length && nodes[index].end <= start) index += 1;
        let last = index;
        while (last < nodes.length && nodes[last].end < end) last += 1;
        if (!nodes[index] || !nodes[last]) continue;
        const range = document.createRange();
        range.setStart(nodes[index].node, start - nodes[index].start);
        range.setEnd(nodes[last].node, end - nodes[last].start);
        if ([...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0)) ranges.push(range);
      }
      return ranges;
    }

    /** 只跟踪当前命中卡片；手动折叠/展开或异步输出重挂载后重建 Range。 */
    function watchHighlight(scope, resolveTarget, needles, stale) {
      let frame = null;
      let target = resolveTarget();
      const refresh = () => {
        if (stale() || !scope.isConnected) { dispose(); return []; }
        target = resolveTarget();
        const ranges = keywordRanges(target, needles);
        if (CSS.highlights && typeof Highlight === 'function') {
          const highlight = new Highlight();
          for (const range of ranges) highlight.add(range);
          CSS.highlights.set(HIGHLIGHT_NAME, highlight);
        }
        return ranges;
      };
      const observer = new MutationObserver(records => {
        const related = !target?.isConnected || records.some(record =>
          target.contains(record.target) ||
          (record.type === 'attributes' && record.target.contains(target)) ||
          [...record.removedNodes].some(node => node === target || node.contains?.(target)),
        );
        if (!related || frame !== null) return;
        frame = requestAnimationFrame(() => { frame = null; refresh(); });
      });
      /**
       * 只观察「结构变化」和「折叠状态变化」，不观察 characterData。
       *
       * 原来带 `characterData: true` 且 `subtree` 覆盖整个会话容器：流式输出每
       * 新增一个 token 都会触发回调，跳转期间这些回调又各自触发 rAF + 全量重扫，
       * 实测跳转耗时里 13 个约 200ms 的长任务主要来自这里。
       *
       * 去掉 characterData 的代价：纯文本内容原地更新时不会刷新高亮。可以接受——
       * 要定位的历史消息是静态的，真正会变的最后一条通常也不是搜索目标；
       * 即便漏了，`waitFor` 的轮询仍会补一次。
       */
      observer.observe(scope, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['hidden', 'aria-expanded', 'data-open', 'data-expanded', 'data-chat-motion'],
      });
      function dispose() {
        observer.disconnect();
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        CSS.highlights?.delete(HIGHLIGHT_NAME);
      }
      stopHighlight = dispose;
      return { refresh };
    }

    /** 从内层输出滚动区向外逐层居中，滚到字符而非整张长卡片的开头。 */
    function scrollMatch(range, scope) {
      for (let element = range.startContainer.parentElement; element && scope.contains(element); element = element.parentElement) {
        const style = getComputedStyle(element);
        const rect = range.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        if (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight) {
          element.scrollTop += rect.top - box.top - element.clientHeight / 2 + rect.height / 2;
        }
        if (/(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth) {
          element.scrollLeft += rect.left - box.left - element.clientWidth / 2 + rect.width / 2;
        }
      }
    }

    async function waitFor(check, deadline, stale) {
      while (!stale()) {
        if (check()) return true;
        if (Date.now() >= deadline) return false;
        await sleep(NAV_POLL_MS);
      }
      return false;
    }

    /**
     * 归一化正文用于比对：宿主的对话行渲染的是 markdown 结果，而 Host 侧给的
     * head 是原始 JSON 文本，直接 includes 会被 `**`、反引号、表格竖线挡住。
     * 两边都去掉这些符号和空白后只剩文字，再比才有意义。
     */
    function normalizeText(value) {
      return (value ?? '').replace(/[\s`*_#>[\]]+|\\+/g, '');
    }

    /** 工具缓存的 messageId 历史上存的是 callId，与普通消息 id 分开解释。 */
    function toolCallId(hit) {
      return hit.role === 't' || hit.mode === 'tool' ? (hit.callId || hit.messageId || '') : '';
    }

    function pickTarget(root, hit) {
      const callId = toolCallId(hit);
      if (callId) return root.querySelector('[data-chat-call-id="' + escapeAttr(callId) + '"]');
      if (hit.mode === 'tool' || hit.role === 't') return null;
      if (typeof hit.messageId === 'string' && hit.messageId.length >= 8) {
        const exact = root.querySelector('[data-chat-node-key$="' + escapeAttr(hit.messageId) + '"]');
        if (exact !== null) return exact;
      }
      // 旧正文记录缺 id 才使用内容指纹；工具命中绝不退到同轮其他消息。
      const all = [...root.querySelectorAll('[data-chat-node-key]')];
      for (const source of [hit.anchor, hit.head]) {
        if (typeof source !== 'string') continue;
        const probe = normalizeText(source).slice(0, 30);
        if (probe.length < 8) continue;
        const matches = all.filter(element => normalizeText(element.textContent).includes(probe));
        matches.sort((a, b) => a.textContent.length - b.textContent.length);
        if (matches.length > 0) return matches[0];
      }
      return null;
    }

    /**
     * 宿主 useSearchableHidden 监听 beforematch 来更新折叠状态。
     * 逐层通知真实祖先，替代 removeAttribute：只去掉 hidden 会被下次 React 渲染覆盖。
     */
    async function revealTarget(resolveTarget, scope, deadline, stale) {
      while (!stale()) {
        const target = resolveTarget();
        if (!target) return false;
        const hidden = [];
        for (let node = target; node && scope.contains(node); node = node.parentElement) {
          if (node.hasAttribute('hidden')) hidden.push(node);
        }
        if (hidden.length === 0) return true;
        const outer = hidden[hidden.length - 1];
        if (outer.getAttribute('hidden') !== 'until-found') return false;
        outer.dispatchEvent(new Event('beforematch'));
        if (!await waitFor(() => !outer.isConnected || !outer.hasAttribute('hidden'), deadline, stale)) return false;
      }
      return false;
    }

    /**
     * 展开工具卡片，直到它的正文里出现关键词。
     *
     * 两层折叠都要过：外层是 `data-disclosure-row`（卡片头），内层是
     * 「… 其余 N 行」这种分段渲染按钮——read / search / diff 类卡片受
     * maxLines 限制（实测 read 只给前 8 行），命中在第 147 行时那段 DOM
     * 根本不存在，Range 当然找不到，表现为「定位到了但没高亮」。
     *
     * 只动 callId 所属这张卡片，不碰同轮的其他工具调用。
     *
     * @returns 展开动作是否完成（能否高亮交给后续 Range 判定）
     */
    async function revealToolDetails(resolveTarget, needles, deadline, stale) {
      const target = resolveTarget();
      if (!target) return false;
      const hasNeedle = (node) => {
        const text = (node.textContent ?? '').toLowerCase();
        return needles.some((needle) => text.includes(needle));
      };
      const findRow = (node) =>
        [...node.querySelectorAll('[data-disclosure-row][aria-expanded]')]
          .find((element) => element.closest('[data-chat-call-id]') === node) ?? null;

      const row = findRow(target);
      if (row !== null && row.getAttribute('aria-expanded') !== 'true') {
        row.click();
        // click 后 state 在下一次 React 提交才更新，同一 JS 调用栈内读旧值不代表点击无效。
        if (!await waitFor(() => findRow(resolveTarget())?.getAttribute('aria-expanded') === 'true', deadline, stale)) {
          return false;
        }
      }

      // 内层分段渲染：一直点「其余 N 行」，直到出现关键词或没有更多可展开。
      for (let round = 0; round < 8; round += 1) {
        const current = resolveTarget();
        if (!current) return false;
        if (hasNeedle(current)) return true;
        const more = [...current.querySelectorAll('button')].find((button) =>
          /其余|expand/i.test(button.getAttribute('aria-label') ?? '') ||
          /其余|more lines/i.test(button.textContent ?? ''),
        );
        if (more === undefined) return true;
        more.click();
        await sleep(80);
      }
      return true;
    }

    /** 侧边栏会话行：宿主给每行挂了 data-row-key="session:<id>"，点击等价于用户手点。 */
    function sidebarRow(sessionId) {
      return document.querySelector(`[data-row-key="session:${escapeAttr(sessionId)}"]`);
    }

    /**
     * 切到目标会话，并确认真的切过去了。
     *
     * ctx.uiWorkspace.openSession 在实测里调用了却不换会话（无异常、无日志），
     * 而点侧边栏同一行可以。所以主路径失败后补一次「点侧边栏」，
     * 两条路都失败才认输，绝不假装切成功。
     */
    async function switchSession(ctx, sessionId) {
      if (currentSessionId() === sessionId) return true;
      try {
        ctx.uiWorkspace.openSession(sessionId);
      } catch (error) {
        console.warn('[session-search] openSession threw:', error);
      }
      await sleep(150);
      if (currentSessionId() === sessionId) return true;

      const row = sidebarRow(sessionId);
      if (row !== null) {
        row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        row.click();
        await sleep(150);
      }
      return currentSessionId() === sessionId;
    }

    /** 坐标定位 → 展开该目标的折叠链 → 持续高亮；不扫描附近轮次。 */
    async function jumpTo(ctx, hit, isStale, needles) {
      clearMarks();
      const version = navigationVersion;
      const stale = () => version !== navigationVersion || isStale();
      const switched = await switchSession(ctx, hit.sessionId);
      if (stale()) return 'stale';
      if (!switched) return 'not-switched';
      const root = document.querySelector('[data-conversation-session="' + escapeAttr(hit.sessionId) + '"]');
      if (!root) return 'not-rendered';
      const resolveTarget = () => pickTarget(root, hit);
      const deadline = Date.now() + JUMP_TIMEOUT_MS;
      if (!resolveTarget()) {
        const binding = ctx.sessions?.binding(hit.sessionId);
        if (binding) await binding.session.loadThrough(hit.seq);
        if (!await waitFor(() => !!resolveTarget(), deadline, stale)) return stale() ? 'stale' : 'not-rendered';
      }
      if (!await revealTarget(resolveTarget, root, deadline, stale)) return stale() ? 'stale' : 'not-visible';
      if (toolCallId(hit) && !await revealToolDetails(resolveTarget, needles, deadline, stale)) return stale() ? 'stale' : 'not-visible';
      if (stale()) return 'stale';
      if (!CSS.highlights || typeof Highlight !== 'function') return 'highlight-unsupported';
      /**
       * 先滚过去，再等高亮。
       *
       * 原来的顺序是「等高亮成功 → 才 scrollMatch」，实测这条路上跳转要 5.2 秒：
       * 定位本身只要 1.4ms、设 scrollTop 只要 2.5ms，时间全耗在等待高亮回调里
       * （跳转期间 13 个约 200ms 的长任务）。用户要的是「跳到那一处」，
       * 高亮是装饰，不该反过来卡住导航。
       *
       * 这里先用目标元素做一次整块居中（快，立即有反馈），高亮到位后再用
       * scrollMatch 做字符级校正——两者目标相同（都让命中居中），差异很小，
       * 不会出现「跳一下又跳一下」。
       */
      const target = resolveTarget();
      if (target) target.scrollIntoView({ block: 'center', behavior: 'auto' });
      if (stale()) return 'stale';
      const highlight = watchHighlight(root, resolveTarget, needles, stale);
      let ranges = [];
      const found = await waitFor(() => {
        ranges = highlight.refresh();
        return ranges.length > 0;
      }, Math.min(deadline, Date.now() + CONTENT_WAIT_MS), stale);
      if (stale()) return 'stale';
      if (found) {
        // 字符级校正：长卡片里命中可能在末尾，整块居中会偏到卡片开头。
        scrollMatch(ranges[0], root);
        return 'ok';
      }
      // 观察者继续跟踪这一张卡片，手动展开/异步挂载后仍会刷新高亮，不强制再次展开。
      return 'no-keyword';
    }

    const S = {
      root: {
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        pointerEvents: 'none',
        zIndex: 60,
      },
      panel: {
        position: 'absolute',
        // Fallback only: the rendered top follows the conversation area's upper edge,
        // so the panel never covers the host's header or tab strip.
        top: 64,
        left: '50%',
        transform: 'translateX(-50%)',
        width: 'min(420px, calc(100vw - 32px))',
        display: 'flex',
        flexDirection: 'column',
        pointerEvents: 'auto',
        background: '#ffffff',
        border: '1px solid #e5e5e5',
        borderRadius: 14,
        boxShadow: '0 10px 28px rgba(0,0,0,.18)',
        overflow: 'hidden',
        fontSize: 13,
        color: '#1f1f1f',
      },
      searchRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '0 12px',
        height: 44,
      },
      input: {
        flex: 1,
        minWidth: 0,
        border: 'none',
        outline: 'none',
        background: 'transparent',
        color: 'inherit',
        fontSize: 14,
        fontFamily: 'inherit',
        padding: 0,
      },
      divider: {
        flex: '0 0 auto',
        width: 1,
        height: 18,
        background: '#e5e5e5',
      },
      closeButton: {
        flex: '0 0 auto',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 24,
        height: 24,
        border: 'none',
        borderRadius: 6,
        background: 'transparent',
        color: '#8c8c8c',
        fontSize: 16,
        lineHeight: 1,
        padding: 0,
        cursor: 'pointer',
      },
      footer: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        height: 38,
        padding: '0 12px',
        borderTop: '1px solid #ececec',
      },
      navGroup: {
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        flex: '0 0 auto',
      },
      navButton: (enabled) => ({
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 26,
        height: 26,
        border: 'none',
        borderRadius: 6,
        background: 'transparent',
        color: '#4b5563',
        fontSize: 14,
        lineHeight: 1,
        padding: 0,
        cursor: enabled ? 'pointer' : 'default',
        opacity: enabled ? 1 : 0.4,
      }),
      countText: {
        flex: '1 1 auto',
        minWidth: 0,
        textAlign: 'right',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: 12,
        color: '#6b7280',
        fontVariantNumeric: 'tabular-nums',
      },
      // 放大镜：自绘 SVG，不依赖宿主图标 sprite 的符号名（换版本就失效）。
      searchIcon: {
        flex: '0 0 auto',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#8c8c8c',
      },
      list: {
        borderTop: '1px solid #e5e5e5',
        // 只露 5 行：列表再高会把下面的会话内容整片挡住，其余滚轮看。
        maxHeight: 205,
        overflowY: 'auto',
      },
      row: (selected) => ({
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        padding: '6px 10px',
        cursor: 'pointer',
        background: selected ? '#f2f3f5' : 'transparent',
      }),
      rowTop: {
        display: 'flex',
        alignItems: 'baseline',
        gap: 8,
        fontSize: 11,
        color: '#8c8c8c',
      },
      // 长消息的分块标记：靠右、不参与省略号竞争（rowTop 里的时间戳已经会截了）。
      rowChunk: {
        flex: '0 0 auto',
        marginLeft: 'auto',
        color: '#8c8c8c',
        opacity: 0.85,
      },
      // 会话头：一级行，点一下展开或收起它的命中。
      groupRow: {
        display: 'flex',
        alignItems: 'baseline',
        gap: 6,
        padding: '5px 10px',
        cursor: 'pointer',
        background: '#f7f7f7',
        borderTop: '1px solid #e5e5e5',
        fontSize: 12,
        color: '#1f1f1f',
        userSelect: 'none',
      },
      groupCaret: { flex: '0 0 auto', width: 10, color: '#8c8c8c' },
      groupTitle: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      groupCount: { flex: '0 0 auto', color: '#2563eb', fontSize: 11 },
      groupTime: { flex: '0 0 auto', color: '#8c8c8c', fontSize: 11 },
      groupMore: { flex: '0 0 auto', color: '#2563eb', fontSize: 11, cursor: 'pointer', textDecoration: 'underline' },
      rowText: {
        fontSize: 12,
        color: '#1f1f1f',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      mark: {
        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d8a33a) 35%, transparent)',
        color: 'inherit',
        borderRadius: 2,
      },
    };

    /**
     * 侧栏 tab 的样式。侧栏比查找面板窄，且要跟随主题浅/深切换，
     * 所以只用 --dsw-alias-* token，不写死颜色。
     *
     * 布局是「头部固定 + 正文独立滚动」，不是「整块滚动」：
     * 原来 root 自己 `overflow: auto`，标题和操作按钮跟着内容一起滚走，
     * 读到长正文中段就找不到「会话定位」了。改成 flex 列之后，
     * 头部是布局的一部分，天然不参与滚动，也比 position: sticky 省掉
     * 「sticky 相对 padding box 定位」那套负偏移调整。
     */
    const T = {
      root: {
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        padding: '10px 12px',
        boxSizing: 'border-box',
        fontSize: 12,
        lineHeight: 1.65,
        color: 'var(--dsw-alias-label-primary, #e6e6e6)',
      },
      /** 正文区：唯一可滚动的一层。minHeight: 0 是 flex 子项能真正收缩的前提。 */
      scroll: {
        flex: '1 1 auto',
        minHeight: 0,
        overflow: 'auto',
      },
      /** 固定层的底边：正文滚到头部下方时不会和标题糊在一起。 */
      head: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        marginBottom: 8,
        flex: '0 0 auto',
      },
      title: {
        flex: '1 1 auto',
        minWidth: 0,
        fontWeight: 600,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      action: {
        flex: '0 0 auto',
        // 定宽：文案在「会话定位 / 定位中…」之间切换时不能让按钮自己伸缩，
        // 否则按一次整行会跳一下，和查找栏里那几个循环按钮是同一个坑。
        minWidth: 62,
        boxSizing: 'border-box',
        textAlign: 'center',
        fontSize: 11,
        padding: '2px 8px',
        border: '1px solid var(--dsw-alias-border-l1, #3c3c3c)',
        borderRadius: 4,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, #b3b3b3)',
        cursor: 'pointer',
      },
      item: { borderTop: '1px solid var(--dsw-alias-border-l1, #3c3c3c)', padding: '8px 0' },
      itemFirst: { paddingTop: 0, borderTop: 'none' },
      itemMeta: {
        display: 'flex',
        gap: 8,
        fontSize: 11,
        color: 'var(--dsw-alias-label-tertiary, #8c8c8c)',
        marginBottom: 4,
      },
      anchor: { color: 'var(--dsw-alias-brand-primary, #4a9eff)' },
      text: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 },
      mark: {
        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d8a33a) 35%, transparent)',
        color: 'inherit',
        borderRadius: 2,
      },
      hint: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #8c8c8c)' },
      error: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #e05c5c)' },
    };

    /** 片段里把命中的关键词包成高亮，同时把文本按关键词切开——只切一次，避免逐字符 DOM。 */
    function renderSnippet(text, needles) {
      const lowered = text.toLowerCase();
      const spans = [];
      let cursor = 0;
      while (cursor < text.length) {
        let best = -1;
        let bestLen = 0;
        for (const needle of needles) {
          const at = lowered.indexOf(needle, cursor);
          if (at >= 0 && (best < 0 || at < best)) {
            best = at;
            bestLen = needle.length;
          }
        }
        if (best < 0) {
          spans.push(text.slice(cursor));
          break;
        }
        if (best > cursor) spans.push(text.slice(cursor, best));
        spans.push(h('mark', { key: `m${best}`, style: S.mark }, text.slice(best, best + bestLen)));
        cursor = best + bestLen;
      }
      return spans;
    }

    function formatTime(ms) {
      if (!ms) return '';
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    /**
     * apply 的 ctx 存在模块级变量里。
     *
     * 不能像最初那样从 slot 的 props 取：props 里只有 use* 系列 hook，没有 ctx，
     * 取到的是 undefined，uiWorkspace.openSession 每次调用都抛 TypeError 被静默吞掉。
     *
     * 也不能在 apply 里包一层 `function Bound(props) { return SearchOverlay({...props, ctx}) }`
     * 再注册：Bound 是每次 inject 新建的函数，React 视为新的组件类型，会卸载重挂，
     * 组件内的 open / 结果状态被反复重置，表现就是按 Ctrl+F 毫无反应。
     * 所以组件引用必须稳定，ctx 走这个模块级单例。
     */
    let hostContext = null;
    let hostShortcuts = null;
    let hostLayout = null;

    /** 放大镜。自绘，不依赖宿主图标 sprite 的符号名。 */
    const magnifier = (size = 14) =>
      h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 7, cy: 7, r: 4.6 }),
        h('line', { x1: 10.4, y1: 10.4, x2: 14, y2: 14 }),
      );

    /**
     * 会话所属工作区的折叠键：会话 header 的 cwd 去掉末尾分隔符；没有 cwd 归到 ''。
     * 顶层纯函数，组件内每处需要判断归属时都用同一套键，避免两处规范化不一致。
     */
    function workspaceKeyOfSession(sessions, sessionId) {
      const cwd = sessions?.[sessionId]?.cwd;
      return typeof cwd === 'string' && cwd.length > 0 ? cwd.replace(/[\\/]+$/, '') : '';
    }

    /** 工作区显示名：cwd 最后一段；没有 cwd 的归到「未知工作区」。 */
    function workspaceNameOf(key) {
      if (key.length === 0) return '未知工作区';
      const parts = key.split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : key;
    }

    /**
     * 全局结果按工作区合并（第一级）：同一 cwd 下的多个会话合成一个工作区节点。
     * groups 已按会话最新命中时间倒序，按首次出现顺序建 map → 工作区顺序同样按最新命中倒序；
     * 工作区内会话保持原顺序，count 是该工作区所有会话命中数之和。
     */
    function groupByWorkspace(groups, sessions) {
      const map = new Map();
      for (const group of groups) {
        const key = workspaceKeyOfSession(sessions, group.sessionId);
        let ws = map.get(key);
        if (ws === undefined) {
          ws = { key, count: 0, newest: 0, sessions: [] };
          map.set(key, ws);
        }
        ws.sessions.push(group);
        ws.count += group.count;
        if (group.newest > ws.newest) ws.newest = group.newest;
      }
      return [...map.values()];
    }

    /**
     * 侧栏里的命中预览。
     *
     * 刻意只做「只读片段 + 跳回原会话」：不复制宿主的对话渲染——markdown、
     * 工具卡片那些要靠宿主的组件树，自己重画一遍必然两边不一致。
     *
     * 坐标全在 tab.meta 里（sessionId / seq / 关键词），刷新后按坐标重取，
     * 所以正文不进持久化状态，侧栏布局存下来也不会被大段文本撑爆。
     */
    function SessionSearchView(props) {
      const rawMeta = props.tab === null || props.tab === undefined ? undefined : props.tab.meta;
      const meta = rawMeta !== null && typeof rawMeta === 'object' ? rawMeta : {};
      const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId : '';
      const seq = typeof meta.seq === 'number' ? meta.seq : -1;
      // 与命中来源同一份快照：工具命中要拿工具输出，不是附近的正文。
      const mode = meta.mode === 'tool' ? 'tool' : 'text';
      const needles = Array.isArray(meta.needles) ? meta.needles.map(String) : [];
      const [view, setView] = useState({ loading: true, items: [], anchorSeq: -1, error: null });

      useEffect(() => {
        if (sessionId.length === 0 || seq < 0) {
          setView({ loading: false, items: [], anchorSeq: -1, error: '这个标签没有记录命中位置' });
          return undefined;
        }
        let cancelled = false;
        (async () => {
          setView((prev) => ({ ...prev, loading: true }));
          try {
            const url =
              `${ROUTE}?op=context&sessionId=${encodeURIComponent(sessionId)}&seq=${seq}&before=1&after=1` +
              // phrase 给宿主半用：分块之后命中可能不在 chunk 0，它靠这个在块里
              // 找出真正命中的那一块，否则预览永远停在消息开头。
              `&phrase=${encodeURIComponent(needles.join(' '))}` +
              (mode === 'tool' ? '&mode=tool' : '');
            const response = await fetch(url, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (cancelled) return;
            setView({
              loading: false,
              items: body.items ?? [],
              anchorSeq: typeof body.anchorSeq === 'number' ? body.anchorSeq : -1,
              error: null,
            });
          } catch (error) {
            if (!cancelled) setView({ loading: false, items: [], anchorSeq: -1, error: String(error) });
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [sessionId, seq, mode]);

      const [switchNote, setSwitchNote] = useState('');
      const [opening, setOpening] = useState(false);
      const openVersion = useRef(0);
      const mounted = useRef(true);
      // 切原会话会卸载当前侧栏；卸载只停止 UI 回写，导航本身继续完成。
      useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
      }, []);
      const openSession = async () => {
        const version = ++openVersion.current;
        const stale = () => version !== openVersion.current;
        const anchor = view.items.find(item => item.seq === view.anchorSeq);
        const role = mode === 'tool' ? 't' : (meta.role ?? anchor?.role ?? 'a');
        const hit = {
          sessionId, seq, mode, role,
          turn: anchor?.turn ?? (typeof meta.turn === 'number' ? meta.turn : 0),
          messageId: typeof meta.messageId === 'string' ? meta.messageId : '',
          callId: mode === 'tool' ? (meta.callId || meta.messageId || '') : '',
          anchor: typeof meta.anchor === 'string' ? meta.anchor : '',
          head: typeof meta.head === 'string' ? meta.head : (anchor?.text?.slice(0, 80) ?? ''),
        };
        setOpening(true);
        setSwitchNote('正在定位…');
        try {
          const outcome = await jumpTo(hostContext ?? props.ctx, hit, stale, needles);
          if (stale() || !mounted.current) return;
          const messages = {
            'not-rendered': '目标记录尚未加载，未跳到其他消息',
            'not-switched': '目标会话未打开',
            'not-visible': '目标折叠层尚未展开',
            'no-keyword': '已定位该记录；当前显示内容未含关键词，展开详情后会自动更新高亮',
            'highlight-unsupported': '当前浏览器未支持文本范围高亮',
          };
          setSwitchNote(outcome === 'ok' || outcome === 'stale' ? '' : (messages[outcome] ?? outcome));
        } catch (error) {
          if (!stale() && mounted.current) setSwitchNote('定位失败：' + String(error));
        } finally {
          if (!stale() && mounted.current) setOpening(false);
        }
      };

      const head = h(
        'div',
        { style: T.head },
        h('span', { style: T.title }, props.tab?.title ?? '命中预览'),
        sessionId.length > 0
          ? h(
              'button',
              {
                type: 'button',
                style: T.action,
                disabled: opening,
                onClick: () => void openSession(),
              },
              opening ? '定位中…' : '会话定位',
            )
          : null,
      );

      const note = switchNote.length > 0 ? h('div', { style: { ...T.hint, flex: '0 0 auto' } }, switchNote) : null;

      /**
       * 外壳：头部与提示常驻，只有 children 那一层滚动。
       *
       * 必须是 rest 参数：调用处按 `shell(...items.map(...))` 展开传进来，
       * 写成 `(children)` 只接到第一条，其余静默丢掉——预览里就只剩一屏，
       * 而且因为第一条恰好很长，看上去像「正常」。
       */
      const shell = (...children) => h('div', { style: T.root }, head, note, h('div', { style: T.scroll }, ...children));

      if (view.loading) {
        return shell(h('div', { style: T.hint }, '读取中…'));
      }
      if (view.error !== null) {
        return shell(h('div', { style: T.error }, view.error));
      }
      if (view.items.length === 0) {
        return shell(h('div', { style: T.hint }, '这条命中没有正文可显示'));
      }

      return shell(
        ...view.items.map((item, index) =>
          h(
            'div',
            { key: `c${item.seq}`, style: index === 0 ? { ...T.item, ...T.itemFirst } : T.item },
            h(
              'div',
              { style: T.itemMeta },
              h('span', null, item.role === 'u' ? '你' : item.role === 't' ? '工具' : '助手'),
              h('span', null, `第 ${item.turn} 轮`),
              h('span', null, formatTime(item.time)),
              item.seq === view.anchorSeq ? h('span', { style: T.anchor }, '命中') : null,
            ),
            h('div', { style: T.text }, highlightText(item.text, needles)),
          ),
        ),
      );
    }

    function SearchOverlay(props) {
      const ctx = props.ctx ?? hostContext;

      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState('');
      // 范围：auto 表示「跟随当前有没有打开的会话」，session / all 是用户手动锁定。
      // 不能在打开查找栏那一刻判一次就定死：那时候对话可能还没渲染，
      // currentSessionId() 拿到 null，从此一直搜全部会话——用户以为在搜本会话，
      // 结果混进了别处的内容。所以每次搜索都重新判。
      const [scopeMode, setScopeMode] = useState('auto');
      const [effectiveScope, setEffectiveScope] = useState('session');
      // 角色筛选：'all' 不过滤，'u' 只看用户说的，'a' 只看助手回复。
      const [roleFilter, setRoleFilter] = useState('all');
      // 时间窗口档位，存 localStorage；默认 7 天。
      const [timeRange, setTimeRange] = useState(() => {
        try {
          const saved = localStorage.getItem(RANGE_KEY);
          return RANGES.some((item) => item.id === saved) ? saved : DEFAULT_RANGE;
        } catch {
          return DEFAULT_RANGE;
        }
      });
      // 紧凑查找条没有结果列表入口，恒为收起：命中由 ↑↓ / Enter 处理。
      const [expanded] = useState(false);
      // 全局检索是三级结构：工作区 → 会话 → 命中。openWorkspaces 管第一级，
      // openGroups 管第二级，命中行本身不再折叠。默认只看工作区清单。
      const [openWorkspaces, setOpenWorkspaces] = useState(() => new Set());
      // 哪几个会话的命中列表是展开的，默认只看会话清单。
      const [openGroups, setOpenGroups] = useState(() => new Set());
      // 展开到全部的会话：服务端每组只采样 5 条，点「显示全部」时单独要一次该会话的全量命中。
      const [fullGroups, setFullGroups] = useState(() => new Map());
      // 检索对象二选一：正文（默认）或工具输出。工具快照体积是正文的数倍，服务端懒建。
      const [mode, setMode] = useState(() => {
        try {
          return localStorage.getItem(MODE_KEY) === 'tool' ? 'tool' : 'text';
        } catch {
          return 'text';
        }
      });
      // 只有用户主动切换命中（↑↓ / 点击）才自动展开对应的会话组；
      // 检索刚完成时 active=0 不该把第一组撑开。
      const autoExpand = useRef(false);
      /**
       * `mode` 记录这份结果是正文还是工具检索的产出。
       *
       * 切模式会重搜，但重搜要等 debounce + 一次往返；这期间 `result` 还是旧模式的
       * 那一份。没有这个字段就只能靠「结果到得比用户手快」来保证界面正确——实测
       * 从工具切回正文时，工具正文混在正文结果里显示。
       */
      const [result, setResult] = useState({ hits: [], total: 0, tookMs: 0, docs: 0, sessions: {}, groups: [], sessionCount: 0, building: false, error: null, loading: false, mode: null });
      const [active, setActive] = useState(-1);
      const [status, setStatus] = useState('');
      const [searchSeq, setSearchSeq] = useState(0);
      const inputRef = useRef(null);
      const jumpToken = useRef(0);
      /**
       * 有效结果列表：把「展开到全部」的会话用全量命中替换掉采样。
       *
       * 必须在这里统一算，不能在渲染时才替换：↑↓ 的选中下标、go 用的
       * hits[index]、状态栏的 N/M 读的必须是同一份列表，两处各算一次必然对不上。
       */
      const effective = useMemo(() => {
        // 结果的 mode 与当前选中的不一致：这份结果属于另一个检索对象，整份别用。
        // 计数、列表、↑↓ 都读 effective，所以一处拦住就都对了。
        if (result.mode !== null && result.mode !== mode) return { hits: [], groups: [] };
        if (result.groups.length === 0) return { hits: result.hits, groups: [] };
        const hits = [];
        const groups = [];
        for (const group of result.groups) {
          const full = fullGroups.get(group.sessionId);
          const from = hits.length;
          if (full !== undefined) hits.push(...full);
          else hits.push(...result.hits.slice(group.from, group.to));
          groups.push({ ...group, from, to: hits.length, full: full !== undefined });
        }
        return { hits, groups };
      }, [result, fullGroups, mode]);

      const workspaceKeyOf = useCallback(
        (sessionId) => workspaceKeyOfSession(result.sessions, sessionId),
        [result.sessions],
      );

      const workspaces = useMemo(
        () => groupByWorkspace(effective.groups, result.sessions),
        [effective.groups, result.sessions],
      );

      // 命中列表放 ref：go 要稳定，否则每次搜索都重建 go，
      // 依赖它的 effect 就会在每次渲染后重复触发一次跳转。
      const hitsRef = useRef(effective.hits);
      hitsRef.current = effective.hits;
      // 分组信息也要给 step 读：扁平（当前会话）与分组（全局）两种模式的
      // ↑↓ 行为不同——前者边选边跳，后者只选。
      const groupsRef = useRef(effective.groups);
      groupsRef.current = effective.groups;
      const activeRef = useRef(0);
      // 关键词也放 ref：go 要保持稳定（依赖里不能带每次输入都变的 needles）。
      const needlesRef = useRef([]);
      // 会话切换计数。除了触发重搜，还要让面板重新测一次几何——放在这里是因为
      // 下面那个几何 effect 要用它做依赖。
      const [sessionTick, setSessionTick] = useState(0);

      // 面板几何：相对**会话内容区**居中，而不是整个视口。
      // 左栏折叠、右栏展开都会改变内容区宽度，所以用 ResizeObserver 跟着量。
      const [geom, setGeom] = useState({ left: null, width: null, top: null });
      // 跳转完成后要把观察者重挂到新的内容容器上（见 go 里的调用）。
      const remeasureRef = useRef(() => {});

      useEffect(() => {
        if (!open) return undefined;
        const target = () =>
          document.querySelector('[data-conversation-session]') ??
          document.querySelector('[data-slot="conversation.view"]');
        const measure = () => {
          const rect = target()?.getBoundingClientRect();
          if (rect === undefined || rect.width === 0) {
            setGeom({ left: null, width: null, top: null });
            return;
          }
          setGeom({
            left: Math.round(rect.left + rect.width / 2),
            width: Math.round(Math.min(420, Math.max(300, rect.width - 32))),
            // Anchor to the conversation area's top edge: the host header and tab
            // strip stay visible, whatever their height happens to be.
            top: Math.round(rect.top + 8),
          });
        };
        const observer = new ResizeObserver(measure);
        let observed = null;
        /**
         * 把观察者绑到当前的内容容器上。
         *
         * 切会话会把 [data-conversation-session] 整个换掉，而跳转过程中
         * sessionTick 是被有意压住的（见会话轮询里的 jumping 判断），所以
         * 不能只靠依赖重建——必须由跳转结束方主动调一次重挂。
         * 只按 [open] 挂一次的话，跳转之后侧栏收起/展开都不再触发测量，
         * 面板就停在偏左的位置。
         */
        const attach = () => {
          const element = target();
          if (element === null) return;
          if (observed !== null) observer.unobserve(observed);
          observer.observe(element);
          observed = element;
        };
        attach();
        measure();
        remeasureRef.current = () => {
          attach();
          measure();
        };
        window.addEventListener('resize', measure);
        return () => {
          remeasureRef.current = () => {};
          observer.disconnect();
          window.removeEventListener('resize', measure);
        };
      }, [open, sessionTick]);

      /**
       * 清掉正文里的高亮。
       *
       * 跳转把原位撑开之后**不再还原回去**——「记快照 → 退出时设回 scrollTop」
       * 这一整套在宿主的无虚拟化容器上不成立：设一次要等全部布局算完，而清掉 mark
       * 会改变内容高度触发重排、宿主的「跟随末尾」还会在下一帧再滚一次，
       * 于是要靠 rAF + 120ms 二次补设去抢，抢不抢得赢取决于宿主的渲染时序。
       * 那就是「设了又被覆盖」反复出现的来源。
       *
       * 现在的口径：跳过去就停在那儿，想回原处用宿主自己的滚动条或 Ctrl+Home。
       * 代价是失去「退出即回到原位」，换来没有时序竞争，且超大会话不再参与这条路径。
       */
      const dropHighlight = useCallback(() => {
        clearMarks();
      }, []);

      /**
       * 关闭查找栏。
       *
       * 必须清掉关键词和命中列表：
       * - 关键词不清，下次 Ctrl+F 会沿用旧词立即搜索并跳到第一条命中；
       * - hitsRef 不清，搜索 effect 是异步的，自动跳转 effect 先跑到时仍能读到
       *   上一次的命中，于是「输入框明明是空的，位置却跳走了」。
       * 同时清高亮——mark 节点挂在宿主正文里，不随浮层卸载消失。
       */
      const close = useCallback(() => {
        setOpen(false);
        setQuery('');
        setStatus('');
        hitsRef.current = [];
        setResult({ hits: [], total: 0, tookMs: 0, docs: 0, sessions: {}, groups: [], sessionCount: 0, building: false, error: null, loading: false, mode: null });
        dropHighlight();
      }, [dropHighlight]);

      /**
       * 按指定范围打开查找栏。
       *
       * 快捷键直接决定范围：Ctrl+F 是「找当前这段对话」，Cmd/Ctrl+Shift+F 是「翻所有对话」。
       * 打开时强制覆盖范围，而不是沿用上次手动切换的选择——否则快捷键的语义会漂移。
       */
      const openWith = useCallback((mode) => {
        // 没有打开的会话时 session 无从谈起，直接落到 all——placeholder 也要跟着对。
        const effective = mode === 'session' && currentSessionId() === null ? 'all' : mode;
        setScopeMode(mode);
        setEffectiveScope(effective);
        // 会话内查找打开时，把可能开着的全局大弹窗关掉，避免两层搜索同时显示。
        try {
          window.dispatchEvent(new CustomEvent('dsh-fis-session-search-open'));
        } catch {
          // CustomEvent 不可用时忽略。
        }
        setOpen(true);
      }, []);

      // 反向：全局搜索打开时，关掉当前会话的局部查找条，避免两层搜索同时存在。
      useEffect(() => {
        const onGlobalOpen = () => close();
        window.addEventListener('dsh-fis-global-search-open', onGlobalOpen);
        return () => window.removeEventListener('dsh-fis-global-search-open', onGlobalOpen);
      }, [close]);

      // 跳转自己也会切换会话。会话轮询必须能区分「用户从侧栏切的」和
      // 「命中跳转切过去的」——后者如果也触发重搜，active 会被重置回 0，
      // 表现就是「按下一处永远停在第一条」。
      // 用计数而不是布尔：连续按方向键会有多次跳转并发，先结束的那个不能把标记清零。
      const jumping = useRef(0);

      // 查找栏开着时用户可能在左侧切换会话，切换后结果要跟着新会话重查。
      //
      // 用 MutationObserver 而不是轮询（原来是 400 ms 一次 setInterval）：
      // 会话容器切换只有两种形态——换掉整个元素（childList）或改它的
      // `data-conversation-session`（attributes）——都是可观察的同步事件。
      // 轮询的 400 ms 是纯延迟 + 空转，而观察者漏不掉任何一次切换。
      //
      // 回调里用 rAF 合并：流式输出会不停往对话里塞节点，childList 触发极密，
      // 每帧最多检查一次就够（一次 querySelector 是微秒级，但没必要每秒做几十次）。
      //
      // 基线放 ref 而不是 effect 局部变量：跳转结束时要把基线同步成跳转后的会话。
      // 一次跨会话跳转如果比观察回调还快，jumping 已经归零、基线却还停在跳转前，
      // 下一次回调就会把「我们自己切过去的」当成用户切换，触发重搜并清掉选中，
      // 表现就是「跨到下一个会话之后前后跳失灵」。
      const lastSessionRef = useRef(null);
      useEffect(() => {
        if (!open) return undefined;
        lastSessionRef.current = currentSessionId();
        let timer = 0;
        let retries = 0;
        /** @returns 是否真的读到了新会话 */
        const check = () => {
          const now = currentSessionId();
          if (now === lastSessionRef.current) return false;
          lastSessionRef.current = now;
          // 跳转本身就是切会话：认下这次变化，但不再触发重搜，否则选中会被清掉。
          if (jumping.current > 0) return true;
          setSessionTick((prev) => prev + 1);
          return true;
        };
        /**
         * 观察者是**边沿触发**的，这是和原来 400ms 轮询最本质的差别。
         *
         * 宿主切换会话时，结构先变、`data-conversation-session` 的新值晚一帧才落到
         * DOM 上。回调里立刻读，读到的还是旧值；而 observer 不会因为「值后来变了」
         * 再通知一次——于是这次切换就永久丢了。轮询是电平触发，下一秒再读总能读到，
         * 所以这个坑原来不存在。
         *
         * 对策：延迟 120ms 再读（给宿主留一帧渲染），仍没读到就再重试，最多两次。
         * 每次 observer 回调都把计数清零，所以新的一次切换永远有完整的重试机会。
         */
        const schedule = () => {
          if (timer !== 0) return;
          timer = setTimeout(() => {
            timer = 0;
            if (!check() && retries < 2) {
              retries += 1;
              schedule();
            } else {
              retries = 0;
            }
          }, 120);
        };
        const observer = new MutationObserver(() => {
          retries = 0;
          schedule();
        });
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['data-conversation-session'],
        });
        return () => {
          observer.disconnect();
          if (timer !== 0) clearTimeout(timer);
        };
      }, [open]);

      /**
       * 展开 / 收起某一个会话的命中列表。
       *
       * 必须先清掉 autoExpand——它是「下一次选中要自动展开所在组」的一次性标记。
       * 若选中项没变（点的正是已选中的那条），消费它的 effect 不会重跑，标记就滞留；
       * 此时点收起，那个 effect 反而因为 openGroups 变化而被触发，把组又加回来，
       * 表现就是「第一次收起没反应，第二次才收起」。手动操作优先级高于自动展开。
       */
      const toggleGroup = useCallback((sessionId) => {
        autoExpand.current = false;
        setOpenGroups((prev) => {
          const next = new Set(prev);
          if (next.has(sessionId)) next.delete(sessionId);
          else next.add(sessionId);
          return next;
        });
      }, []);

      /** 展开 / 收起一个工作区。收起不丢会话的展开状态，再展开时保留上次看到的位置。 */
      const toggleWorkspace = useCallback((key) => {
        autoExpand.current = false;
        setOpenWorkspaces((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      }, []);

      /**
       * 把某个会话的命中从采样换成全部。
       *
       * 服务端每组只采样 5 条（挡住「单会话 400 多条」把列表刷爆），代价是
       * 卡片上写着「共 47 处」却只列 5 条。点「显示全部」时按同一套条件再要一次
       * 该会话的全量——复用 scope=session 的既有路径，不需要额外接口。
       */
      const expandGroup = useCallback(
        async (sessionId) => {
          const text = query.trim();
          if (text.length === 0) return;
          const range = RANGES.find((item) => item.id === timeRange) ?? RANGES[2];
          const since = range.days > 0 ? Date.now() - range.days * 86400000 : 0;
          const url =
            `${ROUTE}?op=query&q=${encodeURIComponent(text)}` +
            `&scope=session&sessionId=${encodeURIComponent(sessionId)}` +
            (roleFilter === 'all' ? '' : `&role=${roleFilter}`) +
            (since > 0 ? `&since=${since}` : '') +
            (mode === 'tool' ? '&mode=tool' : '');
          setStatus('正在读取该会话的全部命中…');
          try {
            const response = await fetch(url, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            setFullGroups((prev) => new Map(prev).set(sessionId, body.hits ?? []));
            setStatus('');
          } catch (error) {
            setStatus(`展开失败：${String(error)}`);
          }
        },
        [query, timeRange, roleFilter, mode],
      );

      /**
       * 让结果列表跟着选中项走。
       *
       * 用 ↑↓ 或 F3 切换命中时，跳转发生在对话区，列表自己的滚动位置不会变——
       * 选中行跑出可视区后就看不到自己在第几条了。block:'nearest' 只在越界时滚动，
       * 不会把已经可见的行反复摆到中间。
       *
       * 结果按会话分组时，命中可能落在收起的组里：先展开那一组，等它渲染完再滚。
       */
      useEffect(() => {
        // 这个标记只消费一次：常开的话，用户点收起会立刻被再展开回去
        // （收起改的是 openGroups，effect 重跑又把它加回来）。
        if (autoExpand.current) {
          autoExpand.current = false;
          const group = effective.groups.find((item) => active >= item.from && active < item.to);
          if (group !== undefined) {
            const key = workspaceKeyOf(group.sessionId);
            const needWorkspace = !openWorkspaces.has(key);
            const needGroup = !openGroups.has(group.sessionId);
            if (needWorkspace) setOpenWorkspaces((prev) => new Set(prev).add(key));
            if (needGroup) setOpenGroups((prev) => new Set(prev).add(group.sessionId));
            if (needWorkspace || needGroup) return;
          }
        }
        const row = document.querySelector(`[data-hit-index="${active}"]`);
        row?.scrollIntoView({ block: 'nearest' });
      }, [active, effective.groups, openGroups, openWorkspaces, workspaceKeyOf]);

      /**
       * 会话标题：用宿主返回的工作目录尾段，取不到就退回短 id。
       * 不引 useSessions 是刻意的——那个 hook 的签名属于宿主 UI 内部约定，
       * 换个版本就可能变，而 cwd 来自会话 header，跨版本稳定。
       */
      const titleOf = useCallback(
        (sessionId) => {
          const meta = result.sessions?.[sessionId];
          const title = typeof meta?.title === 'string' ? meta.title.trim() : '';
          if (title.length > 0) return title;
          const cwd = meta?.cwd;
          if (typeof cwd === 'string' && cwd.length > 0) {
            const parts = cwd.split(/[\\/]/).filter(Boolean);
            // 没有标题时退回「工作区名 · 短 id」：同一工作区下多个无标题会话也必须能区分。
            if (parts.length > 0) return `${parts[parts.length - 1]} · ${sessionId.slice(0, 8)}`;
          }
          if (meta?.origin === 'subagent') return '子会话';
          return sessionId.slice(0, 8);
        },
        [result.sessions],
      );

      useEffect(() => {
        if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return undefined;
        const style = document.createElement('style');
        style.setAttribute('data-plugin-css', STYLE_ID);
        style.textContent = STYLE_TEXT;
        document.head.appendChild(style);
        return () => style.remove();
      }, []);

      // Ctrl/Cmd+F 打开当前会话查找；全局搜索改由 Cmd/Ctrl+Shift+F 的独立大弹窗处理。
      useEffect(() => {
        const onKeyDown = (event) => {
          const key = event.key.toLowerCase();
          const isFind = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && key === 'f';
          if (isFind) {
            // 抢掉浏览器原生查找：这是主人点过头的取舍。
            event.preventDefault();
            event.stopPropagation();
            openWith('session');
            return;
          }
          if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
      }, [open, close, openWith]);

      useEffect(() => {
        if (!open) return;
        const id = requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
        return () => cancelAnimationFrame(id);
      }, [open]);

      useEffect(() => {
        if (!open) return undefined;
        const text = query.trim();
        if (text.length === 0) {
          // 从「有词」退回「空输入」时撤掉高亮。位置不还原——见 dropHighlight 的说明。
          dropHighlight();
          setResult({ hits: [], total: 0, tookMs: 0, docs: 0, sessions: {}, groups: [], sessionCount: 0, building: false, error: null, loading: false, mode: null });
          setStatus('');
          setActive(-1);
          activeRef.current = -1;
          return undefined;
        }
        const timer = setTimeout(async () => {
          setResult((prev) => ({ ...prev, loading: true }));
          const sessionId = currentSessionId();
          // 诊断：跨会话跳转后若出现这行，说明会话轮询仍把它判成了用户切换。
          const effective = scopeMode === 'auto' ? (sessionId === null ? 'all' : 'session') : scopeMode;
          setEffectiveScope(effective);
          const range = RANGES.find((item) => item.id === timeRange) ?? RANGES[2];
          const since = range.days > 0 ? Date.now() - range.days * 86400000 : 0;
          const url =
            `${ROUTE}?op=query&q=${encodeURIComponent(text)}` +
            `&scope=${effective}` +
            (sessionId === null ? '' : `&sessionId=${encodeURIComponent(sessionId)}`) +
            (roleFilter === 'all' ? '' : `&role=${roleFilter}`) +
            (since > 0 ? `&since=${since}` : '') +
            (mode === 'tool' ? '&mode=tool' : '');
          try {
            const response = await fetch(url, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            setResult({
              hits: body.hits ?? [],
              groups: body.groups ?? [],
              sessionCount: body.sessionCount ?? 0,
              total: body.total ?? 0,
              tookMs: body.tookMs ?? 0,
              docs: body.docs ?? 0,
              sessions: body.sessions ?? {},
              building: body.building === true,
              error: null,
              loading: false,
              // 服务端回的是本次检索的 kind；带着它，切模式后的旧结果就能被认出来。
              mode: body.mode === 'tool' ? 'tool' : 'text',
            });
            // 检索完毕不选中任何命中：列表全收起，↑↓ 也先禁用。
            // 用户想前后跳，得先点开某个会话、点中其中一条。
            setActive(-1);
            activeRef.current = -1;
            setOpenWorkspaces(new Set());
            setOpenGroups(new Set());
            setFullGroups(new Map());
            // searchSeq 是「这次搜索得跳一次」的信号，effect 只认它。
            setSearchSeq((prev) => prev + 1);
            // 两种「为什么这次不一样」要说清楚，否则用户只会觉得插件坏了：
            // 单字中文没有 bigram 可切，索引帮不上忙，宿主半退化成全表扫（~575ms）；
            // 目标离已加载窗口太远时要拉历史页，见 SMALL_DISTANCE_MSGS。
            const first = (body.hits ?? [])[0];
            const firstDist = first === undefined ? 0 : distanceMsgs(first);
            const overLarge =
              first !== undefined &&
              (body.groups ?? []).length === 0 &&
              firstDist > SMALL_DISTANCE_MSGS;
            setStatus(
              body.exact === false
                ? '单字（或跨字）查询只能全表扫，慢是正常的；多打一个字会快很多'
                : overLarge
                  ? `第 ${first.turn} 轮距末尾 ${(first.sessionTurns ?? 0) - (first.turn ?? 0)} 轮（约 ${Math.round(firstDist)} 条），超出就地跳转范围；Enter 走侧栏预览`
                  : '',
            );
          } catch (error) {
            setResult({ hits: [], total: 0, tookMs: 0, docs: 0, sessions: {}, groups: [], sessionCount: 0, error: String(error), loading: false, mode: null });
            setStatus('');
          }
        }, DEBOUNCE_MS);
        return () => clearTimeout(timer);
      }, [query, scopeMode, roleFilter, timeRange, sessionTick, open, dropHighlight, mode]);

      /**
       * 索引还在建的时候自己再来问一次。
       *
       * `building` 是**一次响应的快照**，不是订阅——建完之后只要用户不再敲键，
       * 就没有任何东西会去刷新它，界面就永远停在「建索引…」。
       * 工具索引是懒建的，首次要读完 1150 个会话（实测两分钟量级），这段空窗足够
       * 让用户以为插件卡死了。所以只要还报 building，就隔两秒再查一次，
       * 直到它变成 false 为止；没有上限，因为「还在建」本来就是真话，
       * 反复问的代价只是每两秒一次毫秒级查询。
       */
      useEffect(() => {
        if (!open || !result.building) return undefined;
        const timer = setTimeout(() => setSessionTick((prev) => prev + 1), 2000);
        return () => clearTimeout(timer);
      }, [open, result.building, sessionTick]);

      const needles = useMemo(
        () => query.toLowerCase().split(/\s+/).filter(Boolean),
        [query],
      );
      needlesRef.current = needles;

      const go = useCallback(
        async (index) => {
          const hit = hitsRef.current[index];
          if (hit === undefined) return;
          const token = jumpToken.current + 1;
          jumpToken.current = token;
          jumping.current += 1;
          let outcome;
          try {
            outcome = await jumpTo(ctx, hit, () => jumpToken.current !== token, needlesRef.current);
          } finally {
            jumping.current -= 1;
            // 最后一个跳转结束时把轮询基线同步成当前会话：跳转本身就是切会话，
            // 不同步的话下一轮轮询会把它误判为用户切换，重搜并清掉选中。
            if (jumping.current === 0) {
              lastSessionRef.current = currentSessionId();
            }
          }
          // no-keyword 不提示：markdown 渲染把关键词拆开的情况不少，
          // 每出现一次就多一行状态，面板高度跟着跳，看着晃眼。
          const messages = {
            'not-rendered': '这一处还没渲染出来，再按一次或继续翻页',
            'not-switched': '没能切到那个会话，先从左侧点开它再搜',
            'not-visible': '找到了这一处但它是折叠的，展开那一块后再试',
          };
          setStatus(messages[outcome] ?? '');
          // 跳转会把焦点带到别处：switchSession 的侧边栏兜底要点行、切会话后
          // 宿主的会话容器也可能接管焦点。焦点一离开搜索框，方向键就没人接了
          // （全局监听遇到输入类元素会主动让路），表现就是「跨一次会话后键盘失灵」。
          // 宿主会在切会话后的渲染里再抢一次焦点，所以下一帧和 200ms 各补一次。
          if (outcome === 'ok') {
            const refocus = () => inputRef.current?.focus({ preventScroll: true });
            refocus();
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refocus);
            setTimeout(refocus, 200);
            // 切会话把内容容器整个换掉了，几何观察者还绑在旧节点上——不重挂的话，
            // 之后侧栏收起/展开都不再触发测量，搜索框会停在偏左的位置。
            // rAF 赶下一帧，200ms 兜住宿主的布局过渡。
            const remeasure = () => remeasureRef.current();
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(remeasure);
            setTimeout(remeasure, 200);
          }
        },
        [ctx],
      );

      // 只有「一次新搜索完成」才自动跳第一处。用户按方向键、点结果都直接调 go，
      // 不走 effect——否则 setActive 和 effect 会各跳一次，跳转互相打断。
      useEffect(() => {
        if (!open || searchSeq === 0) return;
        // 检索完毕不自动跳转、不选中任何命中：列表保持收起，↑↓ 保持禁用。
        // 用户点开某个会话、点中其中一条，前后跳才启用。
        autoExpand.current = false;
      }, [searchSeq, open]);

      /**
       * 上下移动选中项。
       *
       * 两种模式的取舍不同：
       * - **当前会话内（扁平列表）**：边选边跳。命中就几处，跳转不换会话、
       *   不用重建对话视图，翻起来连按即可，省掉每次一次 Enter。
       * - **全局检索（按会话分组）**：只移动、不跳。跨会话跳转会切走当前阅读位置、
       *   重建整屏，翻十条就是十次重建，反悔还得靠滚动还原找回去。
       *   这里与 IDE 的全局搜索一致：↑↓ 挑，Enter 才过去。
       *
       * 用 ref 记当前下标：setState 是异步的，回调里拿不到新值。
       */
      const step = useCallback(
        (delta) => {
          const count = hitsRef.current.length;
          if (count === 0) return;
          let next;
          if (activeRef.current < 0) {
            // 未选中时从端点开始。
            next = delta > 0 ? 0 : count - 1;
          } else {
            // 回绕：第一条按「上一条」回到最后一条，最后一条按「下一条」回到第一条。
            next = (activeRef.current + delta + count) % count;
            if (next === activeRef.current) return;
          }
          activeRef.current = next;
          // 用户主动切换：允许自动展开命中所在的会话组。
          autoExpand.current = true;
          setActive(next);
          // 全局检索要跨会话重建对话视图，只在 Enter 时才动作；
          // 工具命中的详情通常折叠，保持只选择的交互，
          // 同样交给 Enter 去开侧栏。
          if (mode === 'tool' || groupsRef.current.length > 0) return;
          // 跳得太远不自动跳：边选边跳意味着每按一次方向键就整屏重布局一次，
          // 而目标在已加载窗口之外时还要拉历史页（实测单次 26.8 秒、DOM 涨 8.5 倍），
          // 连按几下就够把浏览器按死。这类命中统一走 Enter → 侧栏。
          const nextHit = hitsRef.current[next];
          if (nextHit !== undefined && distanceMsgs(nextHit) > SMALL_DISTANCE_MSGS) return;
          // 先让选中态渲染出来再跳：跳转会重建对话视图，和 setActive 落在同一批
          // 提交里时，那一行高亮会被重渲染拖慢半拍。
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => void go(next));
          } else {
            void go(next);
          }
        },
        [go, mode],
      );

      /**
       * 在侧栏打开一条命中。
       *
       * 用 tab.meta 携带坐标而不是正文：侧栏布局会被持久化，把几百 KB 的正文
       * 塞进去，每次刷新都要反序列化一遍；坐标让 tab 自己按需取。
       *
       * @returns 是否成功交给侧栏（没装插件或调用失败时返回 false）
       */
      const openPreview = useCallback(
        (hit) => {
          if (hostSidebar === null) return false;
          try {
            hostSidebar.openTab({
              type: TAB_TYPE,
              // id 里带上 mode：同一处 seq 在正文与工具里是两份不同内容，
              // 只按 sessionId:seq 去重的话，先开过正文预览再开工具预览
              // 只会聚焦那个旧 tab（meta 里还是旧口径），看着像没修好。
              id: `${TAB_TYPE}:${mode}:${hit.sessionId}:${hit.seq}`,
              title: `${mode === 'tool' ? '工具 · ' : ''}${titleOf(hit.sessionId)} · 第 ${hit.turn} 轮`,
              meta: {
                sessionId: hit.sessionId,
                seq: hit.seq,
                // 预览要按命中来源取对应快照：工具命中在正文快照里没有对应条目。
                mode,
                role: hit.role,
                callId: mode === 'tool' ? hit.messageId : '',
                anchor: hit.anchor ?? '',
                head: hit.head ?? '',
                // 定位用的两件东西：messageId 精确命中 DOM 键的后缀，
                // turn 是 messageId 缺失时的退化锚点（`-step{turn}:`）。
                turn: hit.turn,
                messageId: typeof hit.messageId === 'string' ? hit.messageId : '',
                needles: needlesRef.current,
              },
              reveal: true,
            });
            return true;
          } catch (error) {
            console.warn('[session-search] openTab threw:', error);
            return false;
          }
        },
        [titleOf, mode],
      );

      /**
       * 打开当前选中项；direction 非 0 时先前进/后退一格。
       *
       * 当前会话的扁平结果里，Enter 连续按就是「下一处」：第一次从无选中落到第 0 条，
       * 之后每次在结果里回绕前进；Shift+Enter 反向。全局检索/工具命中仍只打开当前选中项。
       *
       * 分两种落点：
       * - 全局检索 → 侧栏预览。不切走当前会话，也就不需要定位、高亮、滚动还原
       *   那一整套，跨会话翻结果不再打断阅读。
       * - 当前会话内 → 直接跳。命中和当前视图在同一屏，跳过去比开个 tab 还快。
       */
      const activate = useCallback((direction = 0) => {
        const count = hitsRef.current.length;
        if (count === 0) return;
        let target;
        if (direction === 0) {
          target = activeRef.current < 0 ? 0 : activeRef.current;
        } else {
          target = activeRef.current < 0
            ? (direction > 0 ? 0 : count - 1)
            : (activeRef.current + direction + count) % count;
        }
        if (activeRef.current !== target) {
          activeRef.current = target;
          autoExpand.current = true;
          setActive(target);
        }
        const hit = hitsRef.current[target];
        if (hit === undefined) return;
        // 三种落点，按「能不能安全地在会话里跳」排序：
        // 1. 工具命中：callId 在会话视图里没有对应节点，跳过去必然落空 → 侧栏；
        // 2. 全局检索：跨会话跳会切走当前阅读位置并重建整屏 → 侧栏；
        // 3. 目标在已加载窗口之外：宿主的会话历史是分页加载的（一页 200–500 条、
        //    无页数上限），拉页实测 26.8 秒、DOM 涨 8.5 倍 → 侧栏，并说明原因。
        const dist = distanceMsgs(hit);
        const behind = (hit.sessionTurns ?? 0) - (hit.turn ?? 0);
        /**
         * 先做一次精确判断：目标元素是不是已经在 DOM 里。
         *
         * 距离是拿「会话平均每轮条数」估算出来的，用户如果滚动加载过，窗口早就不止
         * 初始那一页，估算会偏大、把本来零成本的跳转误拦掉。`pickTarget` 实测 1.4ms
         * （messageId 精确匹配），用它兜底比调阈值靠得住。
         */
        const convRoot = document.querySelector(
          '[data-conversation-session="' + escapeAttr(hit.sessionId) + '"]',
        );
        const alreadyRendered = convRoot !== null && pickTarget(convRoot, hit) !== null;
        const tooFar = !alreadyRendered && dist > SMALL_DISTANCE_MSGS;
        const preferPreview = mode === 'tool' || groupsRef.current.length > 0 || tooFar;
        if (preferPreview) {
          if (openPreview(hit)) {
            if (tooFar && mode !== 'tool' && groupsRef.current.length === 0) {
              setStatus(`第 ${hit.turn} 轮距末尾 ${behind} 轮（约 ${Math.round(dist)} 条），超出就地跳转范围，已开预览`);
            }
            return;
          }
          // 没装侧栏：工具命中没有别的落点，拉页的命中也不该退化成一次几十秒的跳转。
          if (mode === 'tool') {
            setStatus('工具命中需要在侧栏预览；未检测到 better-sidebar');
            return;
          }
          if (tooFar) {
            setStatus(`第 ${hit.turn} 轮距末尾 ${behind} 轮（约 ${Math.round(dist)} 条），超出就地跳转范围；需要 better-sidebar 才能预览`);
            return;
          }
        }
        void go(target);
      }, [go, openPreview, mode]);

      const onInputKeyDown = (event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          step(1);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          step(-1);
          return;
        }
        // 当前会话的扁平结果：Enter 连续按切到下一处，Shift+Enter 上一处；
        // 全局检索/工具命中仍由 Enter 打开当前选中项。
        if (event.key === 'Enter') {
          event.preventDefault();
          const localFlat = mode !== 'tool' && groupsRef.current.length === 0;
          activate(localFlat ? (event.shiftKey ? -1 : 1) : 0);
          return;
        }
        if (event.key === 'F3') {
          event.preventDefault();
          step(event.shiftKey ? -1 : 1);
        }
      };

      useEffect(() => {
        if (!open) return undefined;
        const onGlobal = (event) => {
          const active = document.activeElement;
          // 焦点在自己的输入框：交给输入框的 onKeyDown，避免同一次按键走两遍。
          if (active === inputRef.current) return;
          // 焦点在别的输入区（会话输入框、时间下拉等）：用户正在操作，不要抢。
          if (
            active !== null &&
            (active.tagName === 'INPUT' ||
              active.tagName === 'TEXTAREA' ||
              active.tagName === 'SELECT' ||
              active.isContentEditable)
          ) {
            return;
          }

          // 其余情况下（焦点在页面空白、或点了工具栏按钮但没抢走焦点），
          // 移动选中绑在查找栏上：F3 / Shift+F3、↑↓、Alt+↑↓ 都可移动，
          // Enter 打开当前选中项。
          if (event.key === 'F3') {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
            return;
          }
          if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            step(event.key === 'ArrowDown' ? 1 : -1);
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            const localFlat = mode !== 'tool' && groupsRef.current.length === 0;
            activate(localFlat ? (event.shiftKey ? -1 : 1) : 0);
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            step(event.key === 'ArrowDown' ? 1 : -1);
          }
        };
        window.addEventListener('keydown', onGlobal, true);
        return () => window.removeEventListener('keydown', onGlobal, true);
      }, [open, step, activate, mode]);

      if (!open) return null;

      /**
       * 一条命中：二级行，缩进展示。
       *
       * 单击只选中（等价于 ↑↓），双击才打开。单点就跳的话，在列表里看一眼
       * 相邻几条就会连着把当前阅读位置冲掉，而滚动还原只能找回最后一次。
       */
      const hitRow = (hit, index, indent = 26) =>
        h(
          'div',
          {
            key: `${hit.sessionId}:${hit.seq}`,
            'data-hit-index': index,
            style: { ...S.row(index === active), paddingLeft: indent },
            onMouseDown: (event) => {
              event.preventDefault();
              // 选中项确实变了才请求自动展开：点已选中的那行时 setActive 同值、
              // effect 不会重跑，标记会滞留到下一次点收起时才被消费。
              if (activeRef.current !== index) autoExpand.current = true;
              activeRef.current = index;
              setActive(index);
            },
            onDoubleClick: (event) => {
              event.preventDefault();
              activeRef.current = index;
              setActive(index);
              // 走和 Enter 同一条分派：全局检索开侧栏预览，当前会话内跳转。
              activate();
            },
          },
          h(
            'div',
            { style: S.rowTop },
            h('span', null, hit.role === 'u' ? '你' : hit.role === 't' ? '工具' : '助手'),
            h('span', null, `第 ${hit.turn} 轮`),
            h('span', null, formatTime(hit.time)),
            // 长消息的边界要看得见。索引是按 4000 字分块建的，一条超长正文会有多块；
            // 不打这个标记，用户会以为「命中就在消息开头」，也分不清「这条就这么长」
            // 和「后面被切掉了」——旧实现真的会切掉（正文 200k / 工具 20k 硬上限），
            // 那正是「搜不到」与「不存在」无法区分的原因。
            (hit.chunks ?? 1) > 1
              ? h('span', { style: S.rowChunk }, `${Math.round((hit.len ?? 0) / 1000)}k · 第 ${(hit.chunk ?? 0) + 1}/${hit.chunks} 段`)
              : null,
          ),
          h('div', { style: S.rowText }, renderSnippet(hit.snippet, needles)),
        );

      // 计数只放数量。操作提示（Enter 预览 / 打开）挪到导航按钮的 title——
      // 它挤在计数里会把「N / M」推到省略号，而计数本身定宽是为了防位移。
      // 显示用短形态（宽度只够最短那句），完整计数进 title。
      // 54px 的定宽塞不下「1 / 3 · 3 会话（共 40）」，但那串信息悬停能看到。
      const counter =
        result.total === 0
          ? '无结果'
          : active < 0
            ? `${effective.hits.length} 处`
            : `${active + 1} / ${effective.hits.length}`;

      const counterDetail =
        result.total === 0
          ? result.building
            ? '正在建立工具索引…'
            : '无结果'
          : active < 0
            ? `${effective.hits.length} 处` +
              (result.sessionCount > 1 ? ` · ${result.sessionCount} 会话` : '') +
              `（共 ${result.total}）`
            : `${active + 1} / ${effective.hits.length}` +
              (result.sessionCount > 1 ? ` · ${result.sessionCount} 会话` : '') +
              (result.total > effective.hits.length ? `（共 ${result.total}）` : '');

      // Enter 会做什么：工具检索与全局检索开侧栏，当前会话内直接跳。
      const enterHint = mode === 'tool' || effective.groups.length > 0 ? 'Enter 在侧栏预览' : 'Enter 跳转';
      const counterTitle = `${result.loading ? '搜索中' : counterDetail} · ↑↓ 切换 · ${enterHint}`;
      // 第二行右侧：默认报命中数；有一次性反馈（跳得太远、缺侧栏）时让位给那句话。
      const footerText =
        status.length > 0
          ? status
          : result.loading
            ? '搜索中…'
            : result.building
              ? '正在建立工具索引…'
              : result.error !== null
                ? `搜索失败：${result.error}`
                : result.total === 0
                  ? '无结果'
                  : active < 0
                    ? `${effective.hits.length} 个结果，共 ${result.total} 个结果`
                    : `${active + 1} / ${effective.hits.length}`;

      return h(
        'div',
        { style: S.root },
        h(
          'div',
          {
            style: {
              ...S.panel,
              // 量到会话内容区就跟着它居中、从它的上沿往下展开；
              // 量不到（比如对话还没渲染）退回视口居中 + 保守的顶部留白。
              left: geom.left ?? '50%',
              top: geom.top ?? 64,
              width: geom.width ?? 'min(420px, calc(100vw - 32px))',
            },
            role: 'search',
            'aria-label': '会话搜索',
          },
          h(
            'div',
            { style: S.searchRow },
            h('span', { style: S.searchIcon, 'aria-hidden': 'true' }, magnifier(16)),
            h('input', {
              ref: inputRef,
              style: S.input,
              value: query,
              // 搜索范围不占按钮位，改用 placeholder 说明：Ctrl+F 是这段对话，
              // Ctrl+F 是当前会话，Cmd/Ctrl+Shift+F 是全局大弹窗，两者在入口上分开。
              placeholder:
                mode === 'tool'
                  ? '搜索工具输出'
                  : effectiveScope === 'session'
                    ? '搜索当前对话'
                    : '搜索所有会话',
              spellCheck: false,
              'aria-label': '搜索会话内容',
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: onInputKeyDown,
            }),
            h('span', { style: S.divider, 'aria-hidden': 'true' }),
            h(
              'button',
              {
                type: 'button',
                style: S.closeButton,
                title: '关闭 (Esc)',
                'aria-label': '关闭搜索',
                onMouseDown: (event) => event.preventDefault(),
                onClick: close,
              },
              '×',
            ),
          ),
          h(
            'div',
            { style: S.footer },
            h(
              'div',
              { style: S.navGroup },
              h(
                'button',
                {
                  type: 'button',
                  style: S.navButton(effective.hits.length > 0),
                  title: `上一处 (Shift+Enter / Shift+F3) · ${enterHint}`,
                  'aria-label': '上一处',
                  disabled: effective.hits.length === 0,
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => step(-1),
                },
                '↑',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: S.navButton(effective.hits.length > 0),
                  title: `下一处 (Enter / F3) · ${enterHint}`,
                  'aria-label': '下一处',
                  disabled: effective.hits.length === 0,
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => step(1),
                },
                '↓',
              ),
            ),
            h('span', { style: S.countText, title: counterTitle }, footerText),
          ),
          expanded && effective.hits.length > 0
            ? h(
                'div',
                { style: { ...S.list, maxHeight: EXPANDED_MAX } },
                effective.groups.length === 0
                  ? // 旧版宿主不返回 groups 时退回扁平列表，不至于空白
                    effective.hits.map((hit, index) => hitRow(hit, index))
                  : workspaces.flatMap((ws) => {
                      const wsOpen = openWorkspaces.has(ws.key);
                      const wsHead = h(
                        'div',
                        {
                          key: `w:${ws.key}`,
                          title: ws.key.length > 0 ? ws.key : undefined,
                          style: { ...S.groupRow, fontWeight: 600 },
                          onMouseDown: (event) => {
                            event.preventDefault();
                            toggleWorkspace(ws.key);
                          },
                        },
                        h('span', { style: S.groupCaret }, wsOpen ? '▾' : '▸'),
                        h('span', { style: S.groupTitle }, workspaceNameOf(ws.key)),
                        h('span', { style: S.groupCount }, `${ws.count} 处`),
                        h('span', { style: S.groupTime }, formatTime(ws.newest)),
                      );
                      if (!wsOpen) return [wsHead];
                      return [
                        wsHead,
                        ...ws.sessions.flatMap((group) => {
                          const isOpen = openGroups.has(group.sessionId);
                          const shown = group.to - group.from;
                          const head = h(
                            'div',
                            {
                              key: `g:${group.sessionId}`,
                              style: { ...S.groupRow, paddingLeft: 22 },
                              onMouseDown: (event) => {
                                event.preventDefault();
                                toggleGroup(group.sessionId);
                              },
                            },
                            h('span', { style: S.groupCaret }, isOpen ? '▾' : '▸'),
                            h('span', { style: S.groupTitle }, titleOf(group.sessionId)),
                            h('span', { style: S.groupCount }, `${group.count} 处`),
                            h('span', { style: S.groupTime }, formatTime(group.newest)),
                            // 卡片写着「共 47 处」却只列 5 条，用户会以为搜丢了。
                            // 这一行给他一个把该会话全部取回来的入口。
                            group.count > shown && !group.full
                              ? h(
                                  'span',
                                  {
                                    style: S.groupMore,
                                    onMouseDown: (event) => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      setOpenGroups((prev) => new Set(prev).add(group.sessionId));
                                      void expandGroup(group.sessionId);
                                    },
                                  },
                                  `显示全部 ${group.count} 条`,
                                )
                              : null,
                          );
                          if (!isOpen) return [head];
                          return [
                            head,
                            ...effective.hits.slice(group.from, group.to).map((hit, offset) => hitRow(hit, group.from + offset, 40)),
                          ];
                        }),
                      ];
                    }),
              )
            : null,
        ),
      );
    }

    const GLOBAL_SIZE_KEY = 'dsh-find-in-sessions:global-size:v2';
    const isMacPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
    const shortcutPrefix = isMacPlatform ? '⌘' : 'Ctrl+';

    const G = {
      backdrop: {
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(0,0,0,.16)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        pointerEvents: 'auto',
      },
      modal: {
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        minWidth: 480,
        minHeight: 320,
        maxWidth: '92vw',
        maxHeight: '90vh',
        background: '#fafafa',
        border: '1px solid #d9d9d9',
        borderRadius: 20,
        boxShadow: '0 20px 56px rgba(0,0,0,.22)',
        overflow: 'hidden',
        color: '#1f1f1f',
        fontFamily: 'inherit',
      },
      searchRow: {
        flex: '0 0 auto',
        display: 'flex',
        alignItems: 'center',
        padding: '0 22px',
        height: 'calc(54px + var(--dsh-content-font-delta, 0px))',
        borderBottom: '1px solid #e3e3e3',
      },
      input: {
        flex: 1,
        minWidth: 0,
        border: 'none',
        outline: 'none',
        background: 'transparent',
        color: '#1f1f1f',
        fontSize: 'calc(var(--dsh-content-font-size, 14px) + 3px)',
        fontFamily: 'inherit',
        padding: 0,
      },
      body: {
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        padding: '8px 10px 10px',
      },
      sectionTitle: {
        padding: '8px 12px 6px',
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        color: '#858585',
        fontWeight: 500,
      },
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        minHeight: 'calc(40px + var(--dsh-content-font-delta, 0px))',
        padding: '0 12px',
        borderRadius: 10,
        cursor: 'pointer',
        fontSize: 'var(--dsh-content-font-size, 14px)',
        color: '#1f1f1f',
      },
      rowSelected: { background: '#e9e9e9' },
      rowIcon: {
        flex: '0 0 auto',
        width: 'calc(16px + var(--dsh-content-font-delta, 0px))',
        height: 'calc(16px + var(--dsh-content-font-delta, 0px))',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#3f3f3f',
      },
      rowTitle: {
        flex: '1 1 auto',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      rowMeta: {
        flex: '0 0 auto',
        maxWidth: '32%',
        marginLeft: 8,
        color: '#9a9a9a',
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      shortcut: {
        flex: '0 0 auto',
        minWidth: 30,
        boxSizing: 'border-box',
        padding: '2px 6px',
        borderRadius: 6,
        background: '#e5e5e5',
        color: '#4b4b4b',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)',
        textAlign: 'center',
      },
      textMain: {
        flex: '1 1 auto',
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        overflow: 'hidden',
      },
      textTitle: {
        fontSize: 'var(--dsh-content-font-size, 14px)',
        fontWeight: 500,
        color: '#1f1f1f',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      textSnippet: {
        fontSize: 'var(--dsh-content-font-size, 14px)',
        color: '#1f1f1f',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      textSub: {
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        color: '#9a9a9a',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      footer: {
        flex: '0 0 auto',
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        padding: '6px 10px',
        borderTop: '1px solid #e5e5e5',
      },
      tab: (selected) => ({
        border: 'none',
        borderRadius: 9,
        padding: '6px 11px',
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        fontFamily: 'inherit',
        color: selected ? '#1f1f1f' : '#6b6b6b',
        background: selected ? '#e8e8e8' : 'transparent',
        fontWeight: selected ? 600 : 400,
        cursor: 'pointer',
      }),
      status: {
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        color: '#8a8a8a',
        whiteSpace: 'nowrap',
      },
      footerRight: {
        marginLeft: 'auto',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
      },
      select: {
        maxWidth: 150,
        border: 'none',
        outline: 'none',
        background: 'transparent',
        color: '#555',
        fontFamily: 'inherit',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        cursor: 'pointer',
        padding: '2px 2px',
      },
      selectLabel: {
        color: '#8a8a8a',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        whiteSpace: 'nowrap',
      },
      fileBadge: {
        width: 'calc(17px + var(--dsh-content-font-delta, 0px))',
        height: 'calc(17px + var(--dsh-content-font-delta, 0px))',
        boxSizing: 'border-box',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        border: '1px solid #6c6c6c',
        borderRadius: 3,
        color: '#555',
        fontSize: 8,
        fontWeight: 700,
        lineHeight: 1,
        letterSpacing: -0.3,
      },
      hintCenter: {
        height: '100%',
        minHeight: 160,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#8a8a8a',
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
      },
      hint: {
        padding: '14px 14px',
        color: '#888',
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
      },
      more: {
        display: 'block',
        margin: '8px auto 2px',
        padding: '5px 12px',
        border: '1px solid #dcdcdc',
        borderRadius: 8,
        background: '#fff',
        color: '#444',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        cursor: 'pointer',
      },
      resizeHandle: {
        position: 'absolute',
        right: 3,
        bottom: 3,
        width: 14,
        height: 14,
        cursor: 'nwse-resize',
        background:
          'linear-gradient(135deg, transparent 0 45%, #8a8a8a 45% 52%, transparent 52% 60%, #8a8a8a 60% 67%, transparent 67%)',
        opacity: 0.8,
      },
    };

    const iconProps = {
      width: '100%',
      height: '100%',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    };
    const iconCompose = () =>
      h('svg', iconProps, h('path', { d: 'M12 20h9' }), h('path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' }));
    const iconFolder = () => h('svg', iconProps, h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }));
    const iconChat = () => h('svg', iconProps, h('path', { d: 'M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 20l1.2-5.1A8.5 8.5 0 1 1 21 11.5Z' }));
    const iconFile = () => h('svg', iconProps, h('path', { d: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z' }), h('path', { d: 'M14 3v6h6' }));
    const iconGear = () => h('svg', iconProps, h('circle', { cx: 12, cy: 12, r: 3 }), h('path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z' }));
    const iconSliders = () => h('svg', iconProps, h('path', { d: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3' }), h('path', { d: 'M1 14h6M9 8h6M17 16h6' }));
    const iconUser = () => h('svg', iconProps, h('path', { d: 'M20 21a8 8 0 0 0-16 0' }), h('circle', { cx: 12, cy: 7, r: 4 }));
    const iconLink = () => h('svg', iconProps, h('path', { d: 'M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1' }), h('path', { d: 'M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1' }));
    const iconSparkles = () => h('svg', iconProps, h('path', { d: 'm12 3 1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Z' }), h('path', { d: 'M19 15v4M17 17h4M5 3v3M3.5 4.5h3' }));
    const iconPlugin = () => h('svg', iconProps, h('path', { d: 'M9 3v4M15 3v4M7 7h10a2 2 0 0 1 2 2v3a7 7 0 0 1-14 0V9a2 2 0 0 1 2-2Z' }), h('path', { d: 'M12 19v2' }));
    const iconConfig = () => h('svg', iconProps, h('path', { d: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8' }), h('path', { d: 'M14 3v6h6' }), h('circle', { cx: 17, cy: 16, r: 2 }));

    const ACTION_ICONS = {
      compose: iconCompose,
      folder: iconFolder,
      settings: iconGear,
      sliders: iconSliders,
      user: iconUser,
      link: iconLink,
      sparkles: iconSparkles,
      plugin: iconPlugin,
      config: iconConfig,
      chat: iconChat,
    };

    // 只有 DSH 的 commands / slots 服务都拿不到时才退回这份静态列表。
    const STATIC_ACTIONS = [
      { id: 'new-chat', group: '快捷操作', label: '新聊天', icon: 'compose', shortcut: `${shortcutPrefix}N`, keywords: 'new chat 新聊天 新会话 新对话 新建会话 新建对话' },
      { id: 'open-folder', group: '快捷操作', label: '打开文件夹', icon: 'folder', shortcut: `${shortcutPrefix}O`, keywords: 'open folder workspace 打开文件夹 打开工作区 添加工作区' },
      { id: 'settings-general', group: '设置', label: '通用设置', icon: 'settings', kind: 'settings', section: 'general', navLabels: ['通用设置', '通用', 'General'], keywords: 'settings general 设置 通用设置 外观 主题 字体 字号 语言 通知 偏好 会话偏好' },
      { id: 'settings-models', group: '设置', label: '模型', icon: 'sliders', kind: 'settings', section: 'models', navLabels: ['模型', 'Models'], keywords: 'models 模型 ai 提供商 provider api key 密钥 推理' },
      { id: 'settings-account', group: '设置', label: '账号', icon: 'user', kind: 'settings', section: 'account', navLabels: ['账号与余额', '账号', '账户', 'Account'], keywords: 'account 账号 账户 登录 会员' },
      { id: 'settings-remote', group: '设置', label: '远程连接', icon: 'link', kind: 'settings', section: 'remote-connection', navLabels: ['远程连接', '远程访问', 'Remote connection', 'Remote'], keywords: 'remote connection 远程 远程连接 远程访问' },
      { id: 'settings-presets', group: '设置', label: '智能体预设', icon: 'sparkles', kind: 'settings', section: 'agent-presets', navLabels: ['Agent 预设', '智能体预设', '智能体', '预设', 'Agent presets', 'Presets'], keywords: 'agent presets 智能体 预设 prompt' },
      { id: 'settings-config', group: '设置', label: '打开配置文件', icon: 'config', kind: 'open-config', navLabels: ['通用设置', '通用', 'General'], keywords: 'config 配置文件 设置文件 打开配置文件 配置文件编辑' },
      { id: 'plugins', group: '设置', label: '插件管理', icon: 'plugin', kind: 'click', pattern: /^(插件|插件管理|扩展|Plugins|Extensions)$/i, keywords: 'plugins extensions 插件 插件管理 扩展' },
    ];

    const GROUP_ORDER = { '快捷操作': 0, '设置': 1, '插件面板': 2, '插件命令': 3 };

    const COMMAND_ORDER = [
      'session.new', 'session.search', 'workspace.add', 'workspace.openLocal',
      'workspace.files', 'browser.new', 'terminal.new',
      'sidebar.left.toggle', 'sidebar.right.toggle',
      'session.rename', 'session.fork', 'session.archive', 'session.toggleRead',
    ];

    // 已知 DSH 内置命令的分组、图标和搜索词；新命令按 id 前缀归类。
    const COMMAND_META = {
      'session.new': { group: '快捷操作', icon: 'compose', keywords: 'new chat new session 新聊天 新会话 新对话 新建会话 新建对话' },
      'session.search': { group: '快捷操作', icon: 'chat', keywords: 'search sessions 搜索会话 会话搜索 查找会话' },
      'workspace.add': { group: '快捷操作', icon: 'folder', keywords: 'open folder add workspace 打开文件夹 打开工作区 添加工作区 添加文件夹' },
      'workspace.openLocal': { group: '快捷操作', icon: 'link', keywords: 'open workspace locally open in app 在本地打开 本地应用 编辑器' },
      'workspace.files': { group: '快捷操作', icon: 'folder', keywords: 'workspace files 工作区文件 文件树 文件面板' },
      'browser.new': { group: '快捷操作', icon: 'link', keywords: 'browser tab 浏览器 新建浏览器 新标签页' },
      'terminal.new': { group: '快捷操作', icon: 'sliders', keywords: 'terminal shell 终端 新建终端 命令行' },
      'sidebar.left.toggle': { group: '快捷操作', icon: 'sparkles', keywords: 'sidebar toggle 左侧栏 侧栏 切换侧栏' },
      'sidebar.right.toggle': { group: '快捷操作', icon: 'sparkles', keywords: 'right sidebar 右侧栏 右侧面板 切换右侧栏' },
      'session.rename': { group: '快捷操作', icon: 'compose', keywords: 'rename session 重命名会话 重命名' },
      'session.fork': { group: '快捷操作', icon: 'compose', keywords: 'fork session 分支会话 会话分支 分叉' },
      'session.archive': { group: '快捷操作', icon: 'folder', keywords: 'archive session 归档会话 归档' },
      'session.toggleRead': { group: '快捷操作', icon: 'chat', keywords: 'mark as read unread 标记已读 标记未读 未读 已读' },
      'settings.open': { group: '设置', icon: 'settings', order: -100, keywords: 'settings preferences 设置 打开设置 偏好' },
      'shortcuts.open': { group: '设置', icon: 'config', order: 900, keywords: 'keyboard shortcuts 键盘快捷键 快捷键 按键' },
    };

    const BUILTIN_COMMAND_PREFIXES = [
      'session.', 'workspace.', 'sidebar.', 'browser.', 'terminal.', 'settings.', 'shortcuts.',
    ];

    // 这些命令要么只能在特定弹窗里用，要么需要聚焦右侧面板，要么会直接关闭窗口，不进快速通道。
    const BLOCKED_COMMAND_IDS = new Set([
      'page.close', 'page.refresh', 'pane.split', 'pane.fullscreen.toggle',
    ]);

    const SETTINGS_SECTION_META = {
      general: { icon: 'settings', keywords: 'settings general 设置 通用设置 外观 主题 字体 字号 语言 通知 偏好 会话偏好' },
      models: { icon: 'sliders', keywords: 'models 模型 ai 提供商 provider api key 密钥 推理' },
      account: { icon: 'user', keywords: 'account 账号 账号与余额 账户 登录 会员 余额' },
      'remote-connection': { icon: 'link', keywords: 'remote connection 远程 远程连接 远程访问' },
      'agent-presets': { icon: 'sparkles', keywords: 'agent presets 智能体 智能体预设 Agent 预设 预设 prompt' },
    };

    const SETTINGS_NAV_ALIASES = {
      general: ['通用设置', '通用', 'General'],
      models: ['模型', 'Models'],
      account: ['账号与余额', '账号', '账户', 'Account'],
      'remote-connection': ['远程连接', '远程访问', 'Remote connection', 'Remote'],
      'agent-presets': ['Agent 预设', '智能体预设', '智能体', '预设', 'Agent presets', 'Presets'],
    };

    const OPEN_CONFIG_ACTION = {
      id: 'setting:__config',
      kind: 'open-config',
      group: '设置',
      label: '打开配置文件',
      icon: 'config',
      order: 901,
      navLabels: ['通用设置', '通用', 'General'],
      keywords: 'config 配置文件 设置文件 打开配置文件 配置文件编辑',
    };

    // DSH 内置 zh / en / ja / es / fr / de / ru / pt 八种语言。
    const SETTINGS_TRIGGER_LABELS = [
      '设置', 'Settings', '設定', 'Configuración',
      'Paramètres', 'Einstellungen', 'Настройки', 'Configurações',
    ];
    const SETTINGS_TRIGGER_LABEL_SET = new Set(SETTINGS_TRIGGER_LABELS.map((label) => label.toLowerCase()));
    const CONFIG_FILE_PATTERN = /打开配置文件|配置文件位置|Open (?:settings|config|configuration) file|設定ファイルを開く|Abrir archivo de configuración|Ouvrir le fichier de configuration|Konfigurationsdatei öffnen|Открыть файл конфигурации|Abra o arquivo de configuração/i;

    function resolveSlotLabelSafe(options) {
      try {
        const raw = options?.label;
        const value = typeof raw === 'function' ? raw() : raw;
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
      } catch {
        return '';
      }
    }

    function slotEntries(name) {
      const slots = hostContext?.slots;
      if (!slots) return [];
      try {
        const entries = typeof slots.entriesOfSlot === 'function' ? slots.entriesOfSlot(name) : slots.entries(name);
        return Array.isArray(entries) ? entries : [];
      } catch {
        return [];
      }
    }

    function collectShortcutActions() {
      const shortcuts = hostShortcuts;
      if (!shortcuts || typeof shortcuts.catalog?.getSnapshot !== 'function') return [];
      let rows = [];
      let fixedIds = new Set();
      try {
        rows = shortcuts.catalog.getSnapshot() ?? [];
        fixedIds = new Set((shortcuts.fixedCatalog?.getSnapshot?.() ?? []).map((row) => row.id));
      } catch {
        return [];
      }
      const out = [];
      rows.forEach((row, catalogIndex) => {
        const id = row?.id;
        if (typeof id !== 'string' || id.length === 0) return;
        if (fixedIds.has(id) || BLOCKED_COMMAND_IDS.has(id)) return;
        if (id.startsWith('approval.') || id.startsWith('fontSize.') || id.startsWith('documentPreview.')) return;
        const meta = COMMAND_META[id];
        const builtin = Boolean(meta) || BUILTIN_COMMAND_PREFIXES.some((prefix) => id.startsWith(prefix));
        const label = typeof row.label === 'string' && row.label.trim().length > 0 ? row.label.trim() : id;
        const keys = Array.isArray(row.keys) ? row.keys.filter((key) => typeof key === 'string' && key.length > 0) : [];
        const shortcut = keys.length > 0
          ? (keys.includes('+') ? keys.join('') : keys.join(isMacPlatform ? '' : '+'))
          : '';
        const aliases = Array.isArray(row.aliases) ? row.aliases.filter((alias) => typeof alias === 'string').join(' ') : '';
        const orderIndex = COMMAND_ORDER.indexOf(id);
        out.push({
          id: `cmd:${id}`,
          commandId: id,
          kind: 'command',
          group: meta?.group ?? (builtin ? '快捷操作' : '插件命令'),
          label,
          icon: meta?.icon ?? (builtin ? 'sparkles' : 'plugin'),
          shortcut,
          order: meta?.order ?? (orderIndex >= 0 ? orderIndex : catalogIndex + 500),
          keywords: [label, aliases, id, meta?.keywords ?? ''].filter(Boolean).join(' '),
        });
      });
      return out;
    }

    function collectSettingsActions() {
      const rows = slotEntries('settings.section')
        .map((entry) => {
          const options = entry?.options ?? {};
          const id = typeof options.id === 'string' ? options.id : '';
          const order = Number.isFinite(options.order) ? options.order : 0;
          const label = resolveSlotLabelSafe(options) || SETTINGS_NAV_ALIASES[id]?.[0] || id;
          return { id, order, label };
        })
        .filter((row) => row.id.length > 0)
        .sort((a, b) => a.order - b.order);
      if (rows.length === 0) return [];
      return rows.map((row) => {
        const meta = SETTINGS_SECTION_META[row.id];
        const aliases = SETTINGS_NAV_ALIASES[row.id] ?? [];
        const navLabels = [...new Set([row.label, ...aliases].filter(Boolean))];
        return {
          id: `setting:${row.id}`,
          kind: 'settings',
          section: row.id,
          group: '设置',
          label: row.label,
          icon: meta?.icon ?? 'settings',
          order: row.order,
          navLabels,
          keywords: [row.label, row.id, ...aliases, meta?.keywords ?? '', '设置'].join(' '),
        };
      });
    }

    function collectPanelActions() {
      const seen = new Set();
      const rows = [];
      for (const entry of slotEntries('sidebar.panellist')) {
        const options = entry?.options ?? {};
        const id = typeof options.id === 'string' ? options.id : '';
        if (id.length === 0 || seen.has(id)) continue;
        seen.add(id);
        rows.push({
          id,
          label: resolveSlotLabelSafe(options) || id,
          order: Number.isFinite(options.order) ? options.order : 0,
        });
      }
      rows.sort((a, b) => a.order - b.order);
      return rows.map((row) => ({
        id: `panel:${row.id}`,
        kind: 'panel',
        panelId: row.id,
        group: '插件面板',
        label: row.label || row.id,
        icon: 'plugin',
        order: row.order,
        keywords: [row.label, row.id, '插件 插件管理 面板 插件面板'].filter(Boolean).join(' '),
      }));
    }

    function collectActions() {
      const commands = collectShortcutActions();
      const settings = collectSettingsActions();
      const panels = collectPanelActions();
      if (commands.length === 0 && settings.length === 0 && panels.length === 0) return STATIC_ACTIONS;
      const actions = [
        ...commands,
        ...(settings.length > 0 ? [...settings, OPEN_CONFIG_ACTION] : []),
        ...panels,
      ];
      return actions
        .map((action, index) => ({ action, index }))
        .sort((left, right) => {
          const rank = (GROUP_ORDER[left.action.group] ?? 9) - (GROUP_ORDER[right.action.group] ?? 9);
          if (rank !== 0) return rank;
          const leftOrder = Number.isFinite(left.action.order) ? left.action.order : 500;
          const rightOrder = Number.isFinite(right.action.order) ? right.action.order : 500;
          return leftOrder !== rightOrder ? leftOrder - rightOrder : left.index - right.index;
        })
        .map((item) => item.action);
    }

    function findVisibleButton(pattern) {
      const candidates = document.querySelectorAll('button, [role="button"], a');
      for (const element of candidates) {
        if (element.closest('[data-gfs-modal]') !== null) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const parts = [
          element.getAttribute('aria-label'),
          element.getAttribute('title'),
          element.textContent,
        ].filter(Boolean).map((part) => part.replace(/\s+/g, ' ').trim());
        if (parts.some((part) => pattern.test(part)) || pattern.test(parts.join(' '))) return element;
      }
      return null;
    }

    function findVisibleByLabels(labels) {
      const wanted = labels.map((label) => label.toLowerCase());
      const candidates = document.querySelectorAll('button, [role="tab"], [role="button"], a');
      for (const element of candidates) {
        if (element.closest('[data-gfs-modal]') !== null) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const raw = [
          element.getAttribute('aria-label'),
          element.getAttribute('title'),
          element.textContent,
        ].filter(Boolean).map((part) => part.replace(/\s+/g, ' ').trim().toLowerCase());
        if (raw.some((part) => wanted.includes(part))) return element;
      }
      return null;
    }

    function isElementVisible(element) {
      if (element === null || element === undefined) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    function findSettingsPanel() {
      const panels = document.querySelectorAll('[data-shortcut-modal="settings"]');
      for (const panel of panels) {
        if (isElementVisible(panel)) return panel;
      }
      return null;
    }

    function matchesLabels(element, wantedLower) {
      const parts = [
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.textContent,
      ].filter(Boolean).map((part) => part.replace(/\s+/g, ' ').trim().toLowerCase());
      return parts.some((part) => wantedLower.includes(part));
    }

    function findSettingsNav(panel, labels) {
      const wanted = labels
        .filter((label) => typeof label === 'string' && label.trim().length > 0)
        .map((label) => label.replace(/\s+/g, ' ').trim().toLowerCase());
      if (wanted.length === 0) return null;
      const buttons = panel.querySelectorAll('nav button, [role="tab"]');
      for (const button of buttons) {
        if (!isElementVisible(button)) continue;
        if (matchesLabels(button, wanted)) return button;
      }
      return null;
    }

    function findSettingsButton(panel, pattern) {
      const buttons = panel.querySelectorAll('button, [role="button"], a');
      for (const button of buttons) {
        if (!isElementVisible(button)) continue;
        const parts = [
          button.getAttribute('aria-label'),
          button.getAttribute('title'),
          button.textContent,
        ].filter(Boolean).map((part) => part.replace(/\s+/g, ' ').trim());
        if (parts.some((part) => pattern.test(part))) return button;
      }
      return null;
    }

    function waitFor(check, timeout = 1200) {
      return new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
          let result = null;
          try {
            result = check();
          } catch {
            result = null;
          }
          if (result !== null && result !== undefined && result !== false) {
            resolve(result);
            return;
          }
          if (Date.now() - started >= timeout) {
            resolve(null);
            return;
          }
          setTimeout(tick, 40);
        };
        tick();
      });
    }

    async function openSettingsPanel() {
      if (findSettingsPanel() !== null) return true;
      let trigger = null;
      const dialogTriggers = document.querySelectorAll('button[aria-haspopup="dialog"]');
      for (const candidate of dialogTriggers) {
        if (candidate.closest('[data-gfs-modal]') !== null || !isElementVisible(candidate)) continue;
        const parts = [candidate.getAttribute('aria-label'), candidate.getAttribute('title')]
          .filter(Boolean).map((part) => part.replace(/\s+/g, ' ').trim().toLowerCase());
        if (parts.some((part) => SETTINGS_TRIGGER_LABEL_SET.has(part))) {
          trigger = candidate;
          break;
        }
      }
      if (trigger === null) {
        trigger = findVisibleByLabels(SETTINGS_TRIGGER_LABELS)
          ?? findVisibleButton(/^(设置|Settings)$|打开设置|Open settings/i);
      }
      if (trigger !== null) {
        trigger.click();
      } else {
        try {
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: ',', code: 'Comma', bubbles: true, cancelable: true,
            ...(isMacPlatform ? { metaKey: true } : { ctrlKey: true }),
          }));
        } catch {
          return false;
        }
      }
      const panel = await waitFor(findSettingsPanel, 2000);
      return panel !== null;
    }

    async function goSettings(action) {
      if (!(await openSettingsPanel())) {
        return { ok: false, message: '没有找到 DSH 设置入口' };
      }
      const panel = await waitFor(findSettingsPanel, 800);
      if (panel === null) return { ok: false, message: '没有找到 DSH 设置入口' };
      const configPattern = CONFIG_FILE_PATTERN;
      if (action.kind === 'open-config') {
        const generalNav = await waitFor(() => findSettingsNav(panel, action.navLabels ?? ['通用设置', '通用', 'General']), 1200);
        if (generalNav !== null) generalNav.click();
        const button = await waitFor(() => findSettingsButton(panel, configPattern), 1800);
        if (button === null) return { ok: false, message: '当前设置页没有找到「打开配置文件」' };
        button.click();
        return { ok: true };
      }
      const labels = action.navLabels ?? [action.label];
      const target = await waitFor(() => findSettingsNav(panel, labels), 1800);
      if (target === null) return { ok: false, message: `当前 DSH 设置页没有找到「${action.label}」` };
      if (target.getAttribute('aria-current') !== 'true') target.click();
      const wanted = labels
        .filter((label) => typeof label === 'string' && label.trim().length > 0)
        .map((label) => label.replace(/\s+/g, ' ').trim().toLowerCase());
      const activated = await waitFor(() => {
        const active = panel.querySelector('nav button[aria-current="true"], [role="tab"][aria-current="true"]');
        return active !== null && matchesLabels(active, wanted) ? true : null;
      }, 1000);
      if (activated === null) return { ok: false, message: `没有切换到设置项「${action.label}」` };
      return { ok: true };
    }

    function runShortcutAction(action) {
      const shortcuts = hostShortcuts;
      const command = shortcuts?.registry?.commands?.get?.(action.commandId);
      if (shortcuts === null || command === undefined || command === null) {
        return { ok: false, message: `当前 DSH 不支持执行「${action.label}」` };
      }
      const context = { target: null, region: 'page', modal: null, source: 'menu' };
      let result = null;
      try {
        result = command.resolve(context);
      } catch (error) {
        return { ok: false, message: `无法执行「${action.label}」：${String(error)}` };
      }
      if (result?.status === 'handled') {
        try {
          const maybe = result.run();
          if (maybe && typeof maybe.catch === 'function') {
            maybe.catch((error) => console.warn('[session-search] command failed:', error));
          }
          return { ok: true };
        } catch (error) {
          return { ok: false, message: `执行「${action.label}」失败：${String(error)}` };
        }
      }
      if (result?.status === 'blocked' && typeof result.reason === 'string' && result.reason.length > 0) {
        return { ok: false, message: result.reason };
      }
      return { ok: false, message: `当前场景无法使用「${action.label}」` };
    }

    function runPanelAction(action) {
      if (hostLayout === null || typeof hostLayout.selectPanel !== 'function') {
        return { ok: false, message: `当前 DSH 不支持打开「${action.label}」面板` };
      }
      try {
        hostLayout.selectPanel(action.panelId);
        return { ok: true };
      } catch (error) {
        return { ok: false, message: `无法打开「${action.label}」面板：${String(error)}` };
      }
    }

    async function runAction(ctx, action) {
      if (action.kind === 'command') return runShortcutAction(action);
      if (action.kind === 'panel') return runPanelAction(action);
      if (action.kind === 'settings' || action.kind === 'open-config') {
        return goSettings(action);
      }
      if (action.kind === 'click') {
        const element = findVisibleButton(action.pattern);
        if (element === null) return { ok: false, message: `当前界面没有找到「${action.label}」` };
        element.click();
        return { ok: true };
      }
      if (action.id === 'new-chat') {
        const element = findVisibleButton(/新(建|开)?(会话|聊天|对话)|New chat|New session/i);
        if (element !== null) {
          element.click();
          return { ok: true };
        }
        try {
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'n', code: 'KeyN', bubbles: true, cancelable: true,
            ...(isMacPlatform ? { metaKey: true } : { ctrlKey: true }),
          }));
          return { ok: true };
        } catch (error) {
          return { ok: false, message: `无法新建聊天：${String(error)}` };
        }
      }
      if (action.id === 'open-folder') {
        const element = findVisibleButton(/打开文件夹|打开工作区|添加工作区|添加文件夹|Open folder|Open workspace|Add workspace/i);
        if (element !== null) {
          element.click();
          return { ok: true };
        }
        try {
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'o', code: 'KeyO', bubbles: true, cancelable: true,
            ...(isMacPlatform ? { metaKey: true } : { ctrlKey: true }),
          }));
          return { ok: true };
        } catch (error) {
          return { ok: false, message: `无法打开文件夹：${String(error)}` };
        }
      }
      return { ok: false, message: '未知操作' };
    }

    function workspaceLabel(cwd) {
      if (typeof cwd !== 'string' || cwd.length === 0) return '';
      const parts = cwd.split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    }

    function openSidebarHit(hit, needles, title) {
      if (hostSidebar === null) return false;
      try {
        hostSidebar.openTab({
          type: TAB_TYPE,
          id: `${TAB_TYPE}:text:${hit.sessionId}:${hit.seq}:${hit.chunk ?? 0}`,
          title: `${title} · 第 ${hit.turn} 轮`,
          meta: {
            sessionId: hit.sessionId,
            seq: hit.seq,
            mode: 'text',
            role: hit.role,
            callId: '',
            anchor: hit.anchor ?? '',
            head: hit.head ?? '',
            turn: hit.turn,
            messageId: typeof hit.messageId === 'string' ? hit.messageId : '',
            needles,
          },
          reveal: true,
        });
        return true;
      } catch (error) {
        console.warn('[session-search] openTab threw:', error);
        return false;
      }
    }

    async function openGlobalHit(ctx, hit, needles, title) {
      if (hit === undefined || hit === null) return 'missing';
      const same = currentSessionId() === hit.sessionId;
      const convRoot = document.querySelector(
        '[data-conversation-session="' + escapeAttr(hit.sessionId) + '"]',
      );
      const alreadyRendered = convRoot !== null && pickTarget(convRoot, hit) !== null;
      const tooFar = !alreadyRendered && distanceMsgs(hit) > SMALL_DISTANCE_MSGS;
      if ((!same || tooFar) && openSidebarHit(hit, needles, title)) return 'preview';
      return jumpTo(ctx, hit, () => false, needles);
    }

    const RECENT_OPENED_KEY = 'dsh-find-in-sessions:recent-opened:v1';

    function readRecentOpened() {
      try {
        const raw = localStorage.getItem(RECENT_OPENED_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((item) => typeof item?.cwd === 'string' && typeof item?.path === 'string') : [];
      } catch {
        return [];
      }
    }

    function recordRecentOpened(cwd, file) {
      if (typeof cwd !== 'string' || file === null || file === undefined || typeof file.path !== 'string' || file.path.length === 0) return;
      const next = [
        {
          cwd,
          path: file.path,
          absPath: file.absPath,
          name: file.name,
          dir: file.dir,
          ext: file.ext,
          size: file.size,
          mtime: file.mtime,
          at: Date.now(),
        },
        ...readRecentOpened().filter((item) => !(item.cwd === cwd && item.path === file.path)),
      ].slice(0, 80);
      try {
        localStorage.setItem(RECENT_OPENED_KEY, JSON.stringify(next));
      } catch {
        // 存不下就算了，不影响打开文件。
      }
    }

    function recentOpenedEntries(cwd) {
      return readRecentOpened().filter((item) => item.cwd === cwd);
    }

    function recentOpenedFile(item) {
      if (typeof item?.absPath !== 'string' || item.absPath.length === 0 || typeof item?.name !== 'string') return null;
      return {
        path: item.path,
        absPath: item.absPath,
        name: item.name,
        dir: typeof item.dir === 'string' ? item.dir : '',
        ext: typeof item.ext === 'string' ? item.ext : '',
        size: Number.isFinite(item.size) ? item.size : 0,
        mtime: Number.isFinite(item.mtime) ? item.mtime : 0,
        score: 0,
      };
    }

    function encodeFileAddressSegment(value) {
      return encodeURIComponent(value).replace(/%3A/gi, ':');
    }

    function fileAddressFor(sessionId, absolutePath) {
      const normalized = String(absolutePath).replace(/\\/g, '/');
      const encodedPath = normalized.split('/').map(encodeFileAddressSegment).join('/');
      return `dsh-resource://file/session/${encodeFileAddressSegment(String(sessionId))}/${encodedPath}`;
    }

    function getSidebarRight(ctx) {
      try {
        if (ctx && typeof ctx.get === 'function') {
          const direct = ctx.sidebarRight ?? ctx.get('sidebarRight');
          if (direct) return direct;
        }
        if (hostContext && typeof hostContext.get === 'function') {
          return hostContext.sidebarRight ?? hostContext.get('sidebarRight') ?? null;
        }
      } catch (error) {
        console.warn('[session-search] sidebarRight unavailable:', error);
      }
      return null;
    }

    function openWorkspaceFile(ctx, workspace, file, line) {
      if (workspace === null || workspace === undefined || file === null || file === undefined) return false;
      const sidebarRight = getSidebarRight(ctx);
      if (sidebarRight === null || typeof sidebarRight.openResource !== 'function') return false;
      try {
        const address = fileAddressFor(workspace.sessionId, file.absPath);
        const options = Number.isFinite(line) && line > 0 ? { params: { line } } : undefined;
        sidebarRight.openResource(address, options);
        recordRecentOpened(workspace.cwd, file);
        return true;
      } catch (error) {
        console.warn('[session-search] openResource failed:', error);
        return false;
      }
    }

    function globalSizeBounds() {
      const viewportWidth = Math.max(360, window.innerWidth);
      const viewportHeight = Math.max(280, window.innerHeight);
      const minWidth = 480;
      const minHeight = 320;
      return {
        minWidth,
        minHeight,
        maxWidth: Math.max(minWidth, Math.min(960, viewportWidth - 32)),
        maxHeight: Math.max(minHeight, Math.min(760, viewportHeight - 32)),
      };
    }

    function readGlobalSize() {
      const bounds = globalSizeBounds();
      // 默认尺寸对齐 Codex 全局搜索：约 720×500，不再铺满整屏。
      const fallback = {
        width: Math.min(720, bounds.maxWidth),
        height: Math.min(500, bounds.maxHeight),
      };
      try {
        const raw = localStorage.getItem(GLOBAL_SIZE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Number.isFinite(parsed?.width) && Number.isFinite(parsed?.height)) {
            return {
              width: Math.max(bounds.minWidth, Math.min(bounds.maxWidth, Math.round(parsed.width))),
              height: Math.max(bounds.minHeight, Math.min(bounds.maxHeight, Math.round(parsed.height))),
            };
          }
        }
      } catch {
        // 读取失败就用默认尺寸。
      }
      return fallback;
    }

    const GLOBAL_TABS = [
      { id: 'all', label: '全部' },
      { id: 'chat', label: '聊天' },
      { id: 'action', label: '操作' },
      { id: 'file', label: '文件' },
      { id: 'text', label: '文本' },
    ];
    const WORKSPACE_KEY = 'dsh-find-in-sessions:workspace:v1';
    const FILE_TYPE_OPTIONS = [
      { value: '*', label: '全部' },
      { value: '*.ts', label: '*.ts' },
      { value: '*.tsx', label: '*.tsx' },
      { value: '*.js', label: '*.js' },
      { value: '*.jsx', label: '*.jsx' },
      { value: '*.vue', label: '*.vue' },
      { value: '*.md', label: '*.md' },
      { value: '*.json', label: '*.json' },
      { value: '*.css', label: '*.css' },
      { value: '*.html', label: '*.html' },
      { value: '*.py', label: '*.py' },
      { value: '*.go', label: '*.go' },
      { value: '*.java', label: '*.java' },
    ];

    function GlobalSearchModal(props) {
      const ctx = props.ctx ?? hostContext;
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState('');
      const [tab, setTab] = useState('all');
      const [active, setActive] = useState(0);
      const [status, setStatus] = useState('');
      const [actionTick, setActionTick] = useState(0);
      const [recent, setRecent] = useState([]);
      const [data, setData] = useState({
        threads: [], totalThreads: 0, nextCursor: null, loading: false, error: null, building: false,
      });
      const [workspaces, setWorkspaces] = useState([]);
      const [workspaceCwd, setWorkspaceCwd] = useState('');
      const [fileType, setFileType] = useState('*');
      const [wsFiles, setWsFiles] = useState({ files: [], total: 0, loading: false, error: null });
      const [textResults, setTextResults] = useState({ matches: [], total: 0, loading: false, error: null });
      const [size, setSize] = useState(readGlobalSize);
      const inputRef = useRef(null);
      const bodyRef = useRef(null);
      const reqSeq = useRef(0);
      const fileReqSeq = useRef(0);
      const textReqSeq = useRef(0);

      const close = useCallback(() => {
        setOpen(false);
        setQuery('');
        setTab('all');
        setActive(0);
        setStatus('');
        setData({ threads: [], totalThreads: 0, nextCursor: null, loading: false, error: null, building: false });
        setWsFiles({ files: [], total: 0, loading: false, error: null });
        setTextResults({ matches: [], total: 0, loading: false, error: null });
      }, []);

      useEffect(() => {
        const onKeyDown = (event) => {
          const key = (event.key || '').toLowerCase();
          const isGlobal = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && key === 'f';
          if (isGlobal) {
            event.preventDefault();
            event.stopPropagation();
            try {
              window.dispatchEvent(new CustomEvent('dsh-fis-global-search-open'));
            } catch {
              // CustomEvent 不可用时忽略。
            }
            setStatus('');
            setOpen(true);
            requestAnimationFrame(() => {
              inputRef.current?.focus();
              inputRef.current?.select();
            });
            return;
          }
          if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        };
        const onSessionOpen = () => {
          setOpen(false);
          setStatus('');
        };
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('dsh-fis-session-search-open', onSessionOpen);
        return () => {
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('dsh-fis-session-search-open', onSessionOpen);
        };
      }, [open, close]);

      useEffect(() => {
        if (!open) return undefined;
        const id = requestAnimationFrame(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        });
        return () => cancelAnimationFrame(id);
      }, [open]);

      useEffect(() => {
        if (!open) return undefined;
        const bump = () => setActionTick((value) => (value + 1) % 1000000);
        const offs = [];
        try {
          const off = hostShortcuts?.catalog?.subscribe?.(bump);
          if (typeof off === 'function') offs.push(off);
        } catch {
          // 命令目录订阅失败不影响静态列表。
        }
        for (const slotName of ['settings.section', 'sidebar.panellist']) {
          try {
            const off = hostContext?.slots?.subscribe?.(slotName, bump);
            if (typeof off === 'function') offs.push(off);
          } catch {
            // 槽位订阅失败忽略。
          }
        }
        window.addEventListener('dsh-gfs-actions-changed', bump);
        bump();
        return () => {
          window.removeEventListener('dsh-gfs-actions-changed', bump);
          for (const off of offs) {
            try {
              off();
            } catch {
              // 忽略取消订阅失败。
            }
          }
        };
      }, [open]);

      useEffect(() => {
        if (!open) return undefined;
        let cancelled = false;
        (async () => {
          try {
            const response = await fetch(`${ROUTE}?op=recent&limit=20`, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (!cancelled) setRecent(Array.isArray(body.threads) ? body.threads : []);
          } catch {
            if (!cancelled) setRecent([]);
          }
        })();
        return () => { cancelled = true; };
      }, [open]);

      useEffect(() => {
        if (!open) return undefined;
        let cancelled = false;
        (async () => {
          try {
            const response = await fetch(`${ROUTE}?op=workspaces`, { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            const list = Array.isArray(body.workspaces) ? body.workspaces : [];
            if (cancelled) return;
            setWorkspaces(list);
            setWorkspaceCwd((prev) => {
              if (prev.length > 0 && list.some((item) => item.cwd === prev)) return prev;
              let stored = '';
              try {
                stored = localStorage.getItem(WORKSPACE_KEY) ?? '';
              } catch {
                stored = '';
              }
              if (stored.length > 0 && list.some((item) => item.cwd === stored)) return stored;
              const current = currentSessionId();
              const active = list.find((item) => item.sessionId === current);
              return (active ?? list[0])?.cwd ?? '';
            });
          } catch {
            if (!cancelled) {
              setWorkspaces([]);
              setWorkspaceCwd('');
            }
          }
        })();
        return () => { cancelled = true; };
      }, [open]);

      useEffect(() => {
        if (!open) return undefined;
        const text = query.trim();
        if (text.length === 0 || (tab !== 'all' && tab !== 'chat')) {
          setData({ threads: [], totalThreads: 0, nextCursor: null, loading: false, error: null, building: false });
          return undefined;
        }
        const seq = ++reqSeq.current;
        const timer = setTimeout(async () => {
          setData((prev) => ({ ...prev, loading: true, error: null }));
          try {
            const response = await fetch(
              `${ROUTE}?op=query&q=${encodeURIComponent(text)}&scope=all&limit=25`,
              { headers: { accept: 'application/json' } },
            );
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (seq !== reqSeq.current) return;
            setData({
              threads: Array.isArray(body.threads) ? body.threads : [],
              totalThreads: body.totalThreads ?? 0,
              nextCursor: body.nextCursor ?? null,
              loading: false,
              error: null,
              building: !!body.building,
            });
          } catch (error) {
            if (seq === reqSeq.current) {
              setData({ threads: [], totalThreads: 0, nextCursor: null, loading: false, error: String(error), building: false });
            }
          }
        }, DEBOUNCE_MS);
        return () => clearTimeout(timer);
      }, [open, query, tab]);

      // 切换工作区后，上一个工作区的文件/文本结果立即作废，避免加载期间被点击。
      useEffect(() => {
        setWsFiles({ files: [], total: 0, loading: false, error: null });
        setTextResults({ matches: [], total: 0, loading: false, error: null });
      }, [workspaceCwd]);

      useEffect(() => {
        if (!open) return undefined;
        const text = query.trim();
        const active = workspaceCwd.length > 0 && (tab === 'file' || tab === 'all');
        if (!active) {
          setWsFiles({ files: [], total: 0, loading: false, error: null });
          return undefined;
        }
        const seq = ++fileReqSeq.current;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
          setWsFiles((prev) => ({ ...prev, loading: true, error: null }));
          try {
            const limit = text.length === 0 ? 40 : 60;
            const response = await fetch(
              `${ROUTE}?op=workspace-files&cwd=${encodeURIComponent(workspaceCwd)}&q=${encodeURIComponent(text)}&limit=${limit}`,
              { headers: { accept: 'application/json' }, signal: controller.signal },
            );
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (seq !== fileReqSeq.current) return;
            let files = Array.isArray(body.files) ? body.files : [];
            const total = Number.isFinite(body.total) ? body.total : files.length;
            if (text.length === 0) {
              const recentOrder = recentOpenedEntries(workspaceCwd);
              const rank = new Map(recentOrder.map((item, index) => [item.path, index]));
              files = [...files].sort((a, b) => {
                const ra = rank.has(a.path) ? rank.get(a.path) : Number.MAX_SAFE_INTEGER;
                const rb = rank.has(b.path) ? rank.get(b.path) : Number.MAX_SAFE_INTEGER;
                return ra - rb;
              });
              const seen = new Set();
              const merged = [];
              for (const item of recentOrder) {
                const file = recentOpenedFile(item);
                if (file === null || seen.has(file.path)) continue;
                seen.add(file.path);
                merged.push(file);
              }
              for (const file of files) {
                if (seen.has(file.path)) continue;
                seen.add(file.path);
                merged.push(file);
              }
              files = merged.slice(0, 40);
            }
            setWsFiles({ files, total, loading: false, error: null });
          } catch (error) {
            if (error?.name === 'AbortError') return;
            if (seq === fileReqSeq.current) setWsFiles({ files: [], total: 0, loading: false, error: String(error) });
          }
        }, 140);
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [open, tab, query, workspaceCwd]);

      useEffect(() => {
        if (!open) return undefined;
        const text = query.trim();
        const active = workspaceCwd.length > 0 && text.length > 0 && (tab === 'text' || tab === 'all');
        if (!active) {
          setTextResults({ matches: [], total: 0, loading: false, error: null });
          return undefined;
        }
        const seq = ++textReqSeq.current;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
          setTextResults((prev) => ({ ...prev, loading: true, error: null }));
          try {
            const type = tab === 'text' ? fileType : '*';
            const response = await fetch(
              `${ROUTE}?op=workspace-text&cwd=${encodeURIComponent(workspaceCwd)}&q=${encodeURIComponent(text)}&type=${encodeURIComponent(type)}&limit=${tab === 'all' ? 20 : 80}`,
              { headers: { accept: 'application/json' }, signal: controller.signal },
            );
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (seq !== textReqSeq.current) return;
            setTextResults({
              matches: Array.isArray(body.matches) ? body.matches : [],
              total: body.total ?? 0,
              loading: false,
              error: null,
            });
          } catch (error) {
            if (error?.name === 'AbortError') return;
            if (seq === textReqSeq.current) setTextResults({ matches: [], total: 0, loading: false, error: String(error) });
          }
        }, 220);
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [open, tab, query, workspaceCwd, fileType]);

      const trimmed = query.trim();
      const done = trimmed.length === 0;
      const needles = useMemo(
        () => (trimmed.length === 0 ? [] : [...new Set(trimmed.split(/\s+/).filter(Boolean))]),
        [trimmed],
      );
      const selectedWorkspace = useMemo(
        () => workspaces.find((item) => item.cwd === workspaceCwd) ?? null,
        [workspaces, workspaceCwd],
      );
      const allActions = useMemo(() => collectActions(), [actionTick, open]);
      const visibleActions = useMemo(() => {
        const lower = trimmed.toLowerCase();
        if (trimmed.length === 0) {
          return tab === 'action' ? allActions : allActions.filter((action) => action.group === '快捷操作');
        }
        return allActions.filter((action) => `${action.label} ${action.keywords} ${action.group}`.toLowerCase().includes(lower));
      }, [trimmed, tab, allActions]);

      const sections = useMemo(() => {
        const out = [];
        let index = 0;
        const push = (section, row) => section.rows.push({ ...row, index: index++ });
        const pushActionGroups = () => {
          const groups = new Map();
          for (const action of visibleActions) {
            const title = action.group || '操作';
            if (!groups.has(title)) groups.set(title, []);
            groups.get(title).push(action);
          }
          for (const [title, actions] of groups) {
            const section = { title, rows: [] };
            for (const action of actions) push(section, { type: 'action', action });
            out.push(section);
          }
        };
        if (tab === 'all') {
          if (visibleActions.length > 0) pushActionGroups();
          const list = done ? recent : data.threads.slice(0, 10);
          if (list.length > 0) {
            const section = { title: '聊天', rows: [] };
            for (const thread of list) push(section, { type: 'thread', thread, mode: thread.hit ? 'text' : 'title' });
            out.push(section);
          }
          if (done && wsFiles.files.length > 0) {
            const section = { title: '最近的文件', rows: [] };
            for (const file of wsFiles.files.slice(0, 5)) push(section, { type: 'file', file });
            out.push(section);
          }
          if (!done && wsFiles.files.length > 0) {
            const section = { title: '文件', rows: [] };
            for (const file of wsFiles.files.slice(0, 5)) push(section, { type: 'file', file });
            out.push(section);
          }
          if (!done && textResults.matches.length > 0) {
            const section = { title: '文本', rows: [] };
            for (const match of textResults.matches.slice(0, 5)) push(section, { type: 'match', match });
            out.push(section);
          }
        } else if (tab === 'chat') {
          const list = done ? recent : data.threads;
          if (list.length > 0) {
            const section = { title: '聊天', rows: [] };
            for (const thread of list) push(section, { type: 'thread', thread, mode: thread.hit ? 'text' : 'title' });
            out.push(section);
          }
        } else if (tab === 'action') {
          if (visibleActions.length > 0) pushActionGroups();
        } else if (tab === 'file') {
          if (wsFiles.files.length > 0) {
            const section = { title: done ? '最近的文件' : '文件', rows: [] };
            for (const file of wsFiles.files) push(section, { type: 'file', file });
            out.push(section);
          }
        } else if (tab === 'text') {
          if (!done && textResults.matches.length > 0) {
            const section = { title: '文本', rows: [] };
            for (const match of textResults.matches) push(section, { type: 'match', match });
            out.push(section);
          }
        }
        return out;
      }, [tab, done, recent, data.threads, visibleActions, wsFiles.files, textResults.matches]);

      const flatItems = useMemo(() => sections.flatMap((section) => section.rows), [sections]);

      useEffect(() => {
        setActive(0);
      }, [tab, query, open]);

      useEffect(() => {
        if (!open) return;
        const row = bodyRef.current?.querySelector(`[data-gfs-index="${active}"]`);
        row?.scrollIntoView({ block: 'nearest' });
      }, [active, open, flatItems.length]);

      const loadMore = async () => {
        if (!data.nextCursor || data.loading) return;
        const seq = ++reqSeq.current;
        setData((prev) => ({ ...prev, loading: true }));
        try {
          const response = await fetch(
            `${ROUTE}?op=query&q=${encodeURIComponent(trimmed)}&scope=all&limit=25&cursor=${encodeURIComponent(data.nextCursor)}`,
            { headers: { accept: 'application/json' } },
          );
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const body = await response.json();
          if (seq !== reqSeq.current) return;
          setData((prev) => ({
            ...prev,
            threads: [...prev.threads, ...(Array.isArray(body.threads) ? body.threads : [])],
            totalThreads: body.totalThreads ?? prev.totalThreads,
            nextCursor: body.nextCursor ?? null,
            loading: false,
            error: null,
          }));
        } catch (error) {
          if (seq === reqSeq.current) setData((prev) => ({ ...prev, loading: false, error: String(error) }));
        }
      };

      const activateItem = async (item) => {
        if (item === undefined || item === null) return;
        if (item.type === 'action') {
          setStatus('');
          const result = await runAction(ctx, item.action);
          if (result?.ok) close();
          else setStatus(result?.message ?? '操作失败');
          return;
        }
        if (item.type === 'thread') {
          const thread = item.thread;
          if (thread.hit) {
            const title = thread.title || workspaceLabel(thread.cwd) || thread.sessionId.slice(0, 8);
            close();
            await openGlobalHit(ctx, thread.hit, needles, title);
          } else {
            close();
            await switchSession(ctx, thread.sessionId);
          }
          return;
        }
        if (item.type === 'file' || item.type === 'match') {
          if (selectedWorkspace === null) {
            setStatus('未选择工作区');
            return;
          }
          const file = item.type === 'file' ? item.file : item.match;
          const line = item.type === 'match' ? item.match.line : 0;
          if (openWorkspaceFile(ctx, selectedWorkspace, file, line)) close();
          else setStatus('无法打开文件：DSH 文件预览不可用');
        }
      };

      const onInputKeyDown = (event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          if (flatItems.length > 0) setActive((prev) => (prev + 1) % flatItems.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          if (flatItems.length > 0) setActive((prev) => (prev - 1 + flatItems.length) % flatItems.length);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          const item = flatItems[active >= 0 && active < flatItems.length ? active : 0];
          if (item !== undefined) void activateItem(item);
        }
      };

      const startResize = (event) => {
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const startY = event.clientY;
        const startSize = size;
        const bounds = globalSizeBounds();
        let latest = startSize;
        const onMove = (moveEvent) => {
          latest = {
            width: Math.max(bounds.minWidth, Math.min(bounds.maxWidth, startSize.width + moveEvent.clientX - startX)),
            height: Math.max(bounds.minHeight, Math.min(bounds.maxHeight, startSize.height + moveEvent.clientY - startY)),
          };
          setSize(latest);
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          try {
            localStorage.setItem(GLOBAL_SIZE_KEY, JSON.stringify(latest));
          } catch {
            // 忽略存储失败。
          }
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      };

      if (!open) return null;

      const setActiveFromEvent = (index) => (event) => {
        event.preventDefault();
        setActive(index);
      };

      const actionRow = (row) => h(
        'div',
        {
          key: `a:${row.action.id}`,
          'data-gfs-index': row.index,
          role: 'button',
          style: { ...G.row, ...(active === row.index ? G.rowSelected : {}) },
          onMouseDown: setActiveFromEvent(row.index),
          onMouseEnter: () => setActive(row.index),
          onClick: () => void activateItem(row),
        },
        h('span', { style: G.rowIcon }, (ACTION_ICONS[row.action.icon] ?? iconGear)()),
        h('span', { style: G.rowTitle }, row.action.label),
        row.action.shortcut ? h('span', { style: G.shortcut }, row.action.shortcut) : null,
      );

      const threadRow = (row) => {
        const thread = row.thread;
        const title = thread.title?.trim() || thread.snippet?.trim() || thread.sessionId.slice(0, 8);
        const meta = [workspaceLabel(thread.cwd), thread.gitBranch || '', thread.matchCount > 0 ? `${thread.matchCount} 处` : ''].filter(Boolean).join(' · ');
        const selectedStyle = active === row.index ? G.rowSelected : {};
        if (row.mode === 'text') {
          return h(
            'div',
            {
              key: `t:${thread.sessionId}`,
              'data-gfs-index': row.index,
              role: 'button',
              style: { ...G.row, ...selectedStyle },
              onMouseDown: setActiveFromEvent(row.index),
              onMouseEnter: () => setActive(row.index),
              onClick: () => void activateItem(row),
            },
            h('span', { style: G.rowIcon }, iconChat()),
            h(
              'span',
              { style: G.textMain },
              h('span', { style: G.textTitle }, renderSnippet(title, needles)),
              thread.snippet && thread.snippet.trim() !== title
                ? h('span', { style: G.textSub }, renderSnippet(thread.snippet, needles))
                : null,
            ),
            meta.length > 0 ? h('span', { style: G.rowMeta }, meta) : null,
          );
        }
        return h(
          'div',
          {
            key: `t:${thread.sessionId}`,
            'data-gfs-index': row.index,
            role: 'button',
            style: { ...G.row, ...selectedStyle },
            onMouseDown: setActiveFromEvent(row.index),
            onMouseEnter: () => setActive(row.index),
            onClick: () => void activateItem(row),
          },
          h('span', { style: G.rowIcon }, iconChat()),
          h('span', { style: G.rowTitle }, renderSnippet(title, needles)),
          meta.length > 0 ? h('span', { style: G.rowMeta }, meta) : null,
        );
      };

      const fileIconNode = (file) => {
        const rawName = file.name || file.path || '';
        const ext = (file.ext || (rawName.includes('.') ? rawName.slice(rawName.lastIndexOf('.') + 1) : '')).toLowerCase();
        if (ext === 'md' || ext === 'mdx' || ext === 'txt') return iconFile();
        const badge = ext === 'json' ? '{}' : ext.length > 0 ? ext.toUpperCase().slice(0, 2) : '··';
        return h('span', { style: G.fileBadge }, badge);
      };

      const fileRow = (row) => {
        const file = row.file;
        const meta = file.dir || selectedWorkspace?.name || '';
        return h(
          'div',
          {
            key: `f:${file.path}`,
            'data-gfs-index': row.index,
            role: 'button',
            title: file.path,
            style: { ...G.row, ...(active === row.index ? G.rowSelected : {}) },
            onMouseDown: setActiveFromEvent(row.index),
            onMouseEnter: () => setActive(row.index),
            onClick: () => void activateItem(row),
          },
          h('span', { style: G.rowIcon }, fileIconNode(file)),
          h('span', { style: G.rowTitle }, renderSnippet(file.name || file.path, needles)),
          meta.length > 0 ? h('span', { style: G.rowMeta }, meta) : null,
        );
      };

      const matchRow = (row) => {
        const match = row.match;
        return h(
          'div',
          {
            key: `m:${match.path}:${match.line}:${row.index}`,
            'data-gfs-index': row.index,
            role: 'button',
            title: `${match.path}:${match.line}`,
            style: { ...G.row, ...(active === row.index ? G.rowSelected : {}) },
            onMouseDown: setActiveFromEvent(row.index),
            onMouseEnter: () => setActive(row.index),
            onClick: () => void activateItem(row),
          },
          h('span', { style: G.rowIcon }, fileIconNode(match)),
          h(
            'span',
            { style: G.textMain },
            h('span', { style: G.textSnippet }, renderSnippet(match.preview || '', needles)),
            h('span', { style: G.textSub }, `${match.path}:${match.line}`),
          ),
          selectedWorkspace?.name
            ? h('span', { style: G.rowMeta }, selectedWorkspace.name)
            : null,
        );
      };

      const renderRow = (row) => {
        if (row.type === 'action') return actionRow(row);
        if (row.type === 'file') return fileRow(row);
        if (row.type === 'match') return matchRow(row);
        return threadRow(row);
      };

      const loading = tab === 'file'
        ? wsFiles.loading
        : tab === 'text'
          ? textResults.loading
          : tab === 'chat'
            ? data.loading
            : (data.loading || wsFiles.loading || textResults.loading);
      const error = tab === 'file'
        ? wsFiles.error
        : tab === 'text'
          ? textResults.error
          : tab === 'chat'
            ? data.error
            : (data.error ?? wsFiles.error ?? textResults.error);
      const statusText =
        status.length > 0
          ? status
          : loading
            ? '搜索中…'
            : error !== null
              ? `搜索失败：${error}`
              : data.building
                ? '正在建立索引…'
                : '';
      let emptyHint = null;
      if (tab === 'file' && done && !wsFiles.loading && wsFiles.files.length === 0 && error === null) {
        emptyHint = '这个工作区没有可显示的文件';
      } else if (tab !== 'text' && !loading && sections.length === 0 && (trimmed.length > 0 || tab === 'action' || tab === 'chat' || tab === 'all')) {
        emptyHint = '没有找到匹配结果';
      }
      const placeholder = tab === 'action'
        ? '搜索操作'
        : tab === 'file' || tab === 'text'
          ? '搜索文件'
          : '搜索会话';

      return h(
        'div',
        {
          style: G.backdrop,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) close();
          },
        },
        h(
          'div',
          {
            'data-gfs-modal': '1',
            style: { ...G.modal, width: size.width, height: size.height },
            role: 'dialog',
            'aria-label': '全局搜索',
          },
          h(
            'div',
            { style: G.searchRow },
            h('input', {
              ref: inputRef,
              style: G.input,
              value: query,
              placeholder,
              spellCheck: false,
              'aria-label': placeholder,
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: onInputKeyDown,
            }),
          ),
          h(
            'div',
            { ref: bodyRef, style: G.body },
            tab === 'text' && done
              ? h('div', { style: G.hintCenter }, '输入内容以搜索文件')
              : [
                ...sections.flatMap((section) => [
                  h('div', { key: `s:${section.title}`, style: G.sectionTitle }, section.title),
                  ...section.rows.map(renderRow),
                ]),
                tab === 'file' && wsFiles.files.length > 0
                  ? h('button', { key: 'file-count', type: 'button', style: G.more, onMouseDown: (event) => event.preventDefault(), onClick: () => undefined }, `共 ${wsFiles.total} 个文件`)
                  : null,
                (tab === 'all' || tab === 'chat') && !done && data.nextCursor && !data.loading
                  ? h('button', { key: 'load-more', type: 'button', style: G.more, onMouseDown: (event) => event.preventDefault(), onClick: () => void loadMore() }, '加载更多')
                  : null,
                emptyHint !== null ? h('div', { key: 'empty-hint', style: G.hint }, emptyHint) : null,
                tab === 'text' && !done && !loading && sections.length === 0
                  ? h('div', { key: 'text-empty', style: G.hint }, '没有找到匹配结果')
                  : null,
              ],
          ),
          h(
            'div',
            { style: G.footer },
            ...GLOBAL_TABS.map((item) => h(
              'button',
              {
                key: item.id,
                type: 'button',
                style: G.tab(tab === item.id),
                onMouseDown: (event) => event.preventDefault(),
                onClick: () => setTab(item.id),
              },
              item.label,
            )),
            h(
              'div',
              { style: G.footerRight },
              tab === 'file' || tab === 'text'
                ? h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: 2, minWidth: 0 } },
                  h('span', { style: { width: 14, height: 14, color: '#666', flex: '0 0 auto' } }, iconFolder()),
                  h(
                    'select',
                    {
                      style: G.select,
                      value: workspaceCwd,
                      'aria-label': '工作区',
                      title: workspaceCwd || '选择工作区',
                      disabled: workspaces.length === 0,
                      onChange: (event) => {
                        const next = event.target.value;
                        setWorkspaceCwd(next);
                        try {
                          localStorage.setItem(WORKSPACE_KEY, next);
                        } catch {
                          // 忽略存储失败。
                        }
                      },
                    },
                    workspaces.length === 0
                      ? h('option', { value: '', title: '没有可用工作区' }, '工作区')
                      : workspaces.map((item) => h('option', { key: item.cwd, value: item.cwd, title: item.cwd }, item.name)),
                  ),
                )
                : null,
              tab === 'text'
                ? h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: 2, minWidth: 0 } },
                  h('span', { style: G.selectLabel }, '文件类型：'),
                  h(
                    'select',
                    {
                      style: G.select,
                      value: fileType,
                      'aria-label': '文件类型',
                      title: '文件类型过滤',
                      onChange: (event) => setFileType(event.target.value),
                    },
                    FILE_TYPE_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
                  ),
                )
                : null,
              statusText.length > 0 ? h('span', { style: G.status }, statusText) : null,
            ),
          ),
          h('div', {
            style: G.resizeHandle,
            title: '拖拽调整大小',
            onMouseDown: startResize,
          }),
        ),
      );
    }

    function SearchRoot(props) {
      return h(React.Fragment, null, h(SearchOverlay, props), h(GlobalSearchModal, props));
    }

    /**
     * 把预览 tab 注册到 better-sidebar。
     *
     * 侧栏是真·可选依赖：服务拿不到就保持 hostSidebar 为 null，搜索结果退回
     * 「跳转」那条老路，搜索本身不受影响。服务可能比本插件晚就绪（bundle 里
     * 加载顺序不定），所以先试一次、拿不到就短轮询几次再放弃。
     *
     * 放弃时要让用户在界面上看见，而不只是控制台：缺了它全局检索和工具检索
     * 都点不开，表现是「点了没反应」，不给提示就只能当成 bug 报。
     */
    function mountSidebarTab(host) {
      let tries = 0;
      const attempt = () => {
        const sidebar = host.get('betterSidebar');
        if (sidebar === undefined || sidebar === null) return false;
        hostSidebar = sidebar;
        setSidebarMissing(false);
        host.effect(() =>
          sidebar.registerTab({
            id: TAB_TYPE,
            title: '命中预览',
            description: '搜索命中的上下文片段',
            // 不进 + 菜单：这一页只能由搜索结果带坐标打开，没有独立入口。
            hidden: true,
            // 同一处命中反复打开只聚焦同一个 tab，不堆一列重复页。
            dedupeKey: (tab) => tab.id,
            component: SessionSearchView,
          }),
        );
        return true;
      };
      if (attempt()) return;
      const timer = setInterval(() => {
        tries += 1;
        if (attempt() || tries >= 10) {
          clearInterval(timer);
          if (hostSidebar === null) {
            setSidebarMissing(true);
            console.warn(
              '[session-search] 未检测到 dsh-better-sidebar：全局检索、工具检索与超大会话的预览都不可用，只剩当前会话内的就地跳转',
            );
          }
        }
      }, 300);
    }

    return {
      inject: ['slots', 'sessions', 'uiWorkspace'],
      apply(host) {
        hostContext = host;
        host.slots.inject('shell.overlay', () =>
          host.slots.register({ name: 'shell.overlay', id: 'session-search', order: 90 }, SearchRoot),
        );
        mountSidebarTab(host);
        host.inject(['shortcuts'], (scope) => {
          hostShortcuts = scope.get('shortcuts') ?? null;
          try {
            window.dispatchEvent(new Event('dsh-gfs-actions-changed'));
          } catch {
            // 忽略事件派发失败。
          }
          scope.effect(() => () => {
            hostShortcuts = null;
          }, 'session-search: shortcuts service');
        });
        host.inject(['layout'], (scope) => {
          hostLayout = scope.get('layout') ?? null;
          scope.effect(() => () => {
            hostLayout = null;
          }, 'session-search: layout service');
        });
        host.effect(() => () => clearMarks());
      },
    };
  },
});
