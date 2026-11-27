// ==UserScript==
// @name         TextCrawler 浏览器文本抓取器
// @namespace    textcrawler.local
// @version      1.0.0
// @description  提取当前网页正文并保存为 TXT/Markdown，支持按章节链接批量抓取。参考 DownloadAllContent 的正文提取思路。
// @match        http://*/*
// @match        https://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

/*
 * 用法：
 * 1. 浏览器安装 Tampermonkey / Violentmonkey
 * 2. 把本文件（.user.js）拖入浏览器安装
 * 3. 打开任意网页，从油猴菜单选择功能，或用右上角面板
 * 快捷键：Alt+Q 保存本页TXT / Alt+W 保存本页MD / Alt+B 批量抓取 / Alt+S 打开面板
 *
 * 注意：批量抓取需在脚本管理器中允许跨域请求（GM_xmlhttpRequest）。
 */
(function () {
  'use strict';

  var CONFIG_KEY = 'tc_config_v1';
  var DEFAULTS = {
    contentSelector: '',
    linkSelector: '',
    excludeSelector: '.ads,.advertisement,.ad-banner,.comments,.comment-list,.sidebar,#sidebar,.nav,#nav,.footer,#footer,.header,#header,.share,.related,.recommend,.breadcrumb',
    delay: 1000,
    jitter: 1000,
    rpm: 30,
    retry: 2,
    retryDelay: 5000,
    autoSaveEvery: 0,
    wkMode: true,
    bookName: '',
    author: '',
    sourceName: '',
    notifyLevel: 1,
    bom: true,
    maxChapters: 300
  };

  var cfg = loadConfig();
  var panel = null;
  var statusEl = null;
  var busy = false;
  var abortFlag = false;
  var picker = null;
  var currentResults = [];
  var currentFormat = 'txt';

  function loadConfig() {
    var saved = null;
    try { saved = GM_getValue(CONFIG_KEY, null); } catch (e) {}
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) {
      out[k] = saved && typeof saved[k] !== 'undefined' ? saved[k] : DEFAULTS[k];
    });
    return out;
  }

  function saveConfig() {
    try { GM_setValue(CONFIG_KEY, cfg); } catch (e) {}
  }

  // 通知分级：0=关闭系统通知 1=仅关键(默认) 2=全部；quiet 只更新面板状态栏
  // 所有通知都会写进面板状态栏和控制台，系统通知只在符合级别时弹出
  var lastNotice = { msg: '', time: 0 };
  function notify(msg, opts) {
    opts = opts || {};
    console.log('[TextCrawler] ' + msg);
    if (statusEl) statusEl.textContent = msg;
    if (opts.quiet) return;
    var level = Number(cfg.notifyLevel == null ? 1 : cfg.notifyLevel);
    if (level <= 0) return;
    if (level === 1 && !opts.important) return;
    var now = Date.now();
    if (msg === lastNotice.msg && now - lastNotice.time < 2000) return;
    lastNotice.msg = msg;
    lastNotice.time = now;
    try { GM_notification(msg, 'TextCrawler'); } catch (e) {}
  }

  function safeName(name) {
    return (name || 'text').replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 120);
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /* ---------- 正文提取 ---------- */

  var SIMPLE_TAGS = /^(P|SPAN|A|B|STRONG|I|EM|FONT|BR|H[1-6]|LI|UL|OL|DL|DD|DT|CODE|PRE|IMG|HR|SMALL|TIME|ABBR|Q|MARK|DEL|INS|SUB|SUP|U|S|FIGURE|FIGCAPTION|BLOCKQUOTE)$/;
  var BLOCK_TAGS = /^(DIV|P|BR|H[1-6]|LI|UL|OL|DL|DD|DT|PRE|BLOCKQUOTE|TR|TABLE|SECTION|ARTICLE|HEADER|FOOTER|ASIDE|HR|FIGURE|FIGCAPTION)$/;
  var COMMON_CONTENT = [
    'article', 'main', '[itemprop="articleBody"]', '.article-content',
    '.entry-content', '.post-content', '.content', '#content',
    '.detail', '.article', '.text', '.post-body', '#article'
  ];

  function getTextLen(el) {
    return (el && (el.innerText || el.textContent) || '').trim().length;
  }

  // 链接文字占总文字的比例：目录/导航容器几乎全是链接，占比接近 1
  function linkRatio(el) {
    if (!el) return 1;
    var total = getTextLen(el);
    if (!total) return 1;
    var links = el.querySelectorAll('a');
    var linkLen = 0;
    for (var i = 0; i < links.length; i++) linkLen += getTextLen(links[i]);
    return linkLen / total;
  }

  function markHidden(doc) {
    if (!doc.defaultView) return;
    var all = doc.querySelectorAll('body *');
    for (var i = 0; i < all.length; i++) {
      var s;
      try { s = doc.defaultView.getComputedStyle(all[i]); } catch (e) { continue; }
      if (s && (s.display === 'none' || s.visibility === 'hidden' || s.fontSize === '0px')) {
        all[i].setAttribute('data-tc-hidden', '1');
      }
    }
  }

  // 判断文本是否像"目录/链接列表"：大量短行、章节标题行占比高、或"章节+日期"交替，且几乎没有长段落
  function looksLikeLinkList(text) {
    var lines = String(text || '').split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (lines.length < 3) return false;
    var short = 0, chapterish = 0, dateish = 0, longPara = 0;
    lines.forEach(function (l) {
      if (l.length <= 40) short++;
      else if (l.length >= 60) longPara++;
      if (/第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节回卷部篇集]/.test(l)) chapterish++;
      // 纯日期/时间行，如 2026.17.05、2026-17-05、17:05 等（目录常配更新时间）
      if (/^\d{2,4}[-./年]\d{1,2}[-./月]\d{1,2}日?(\s|$)|^\d{1,2}:\d{2}(\s|$)/.test(l)) dateish++;
    });
    var n = lines.length;
    // 有像样的长段落（>=60字）就不像目录
    if (longPara >= 1 && longPara / n >= 0.05) return false;
    // 八成以上是短行 + 章节标题行占比>=0.35（目录里常混日期/字数行，占比会被稀释）
    if (short / n >= 0.8 && chapterish / n >= 0.35) return true;
    // "第X章"与日期交替：两者合计占多数
    if (short / n >= 0.8 && (chapterish + dateish) / n >= 0.6) return true;
    return false;
  }

  // 文本里是否有真正的长段落（正文的正面判据）
  function hasLongParagraph(text) {
    var lines = String(text || '').split(/\n+/);
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].trim().length >= 60) return true;
    }
    return false;
  }

  // 噪音行：站点导航、书籍榜单（书名/作者/连载状态/字数）、单字数字等
  // 用于识别"热搜榜+导航+页脚"这类被误当正文的容器
  function isNoiseLine(l) {
    return /^(首页|个人中心|储值|充值|全部小说|浏览记录|搬人计划|排行榜|繁體|简体|返回首页|撰写书评|加入书架|加入书签|标记读完|读完的第|本书|上一章|下一章|上一页|下一页|返回目录|返回列表|目录|继续阅读|全文阅读)/.test(l) ||
      /^(连载中|完结|已完结)\s*[·•]?\s*\d+\s*章/.test(l) ||
      /^[·•]?\s*\d+\s*万字/.test(l) ||
      /^\d{1,3}$/.test(l);
  }

  function noiseRatio(text) {
    var lines = String(text || '').split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (lines.length < 3) return 0;
    var noise = 0;
    lines.forEach(function (l) { if (isNoiseLine(l)) noise++; });
    return noise / lines.length;
  }

  function findLargestSimpleContainer(root, exclude) {
    var nodes = root.querySelectorAll('div,article,main,section,td,pre,ul,ol');
    var best = null, bestLen = 0;
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (exclude && (el === exclude || (el.contains && el.contains(exclude)))) continue;
      var children = Array.prototype.slice.call(el.children);
      var simple = true;
      for (var j = 0; j < children.length; j++) {
        if (!SIMPLE_TAGS.test(children[j].nodeName)) { simple = false; break; }
      }
      if (!simple) continue;
      // 目录/导航类容器链接占比极高，跳过，避免抓到一堆章节链接标题
      if (linkRatio(el) > 0.5) continue;
      // 榜单/导航/页脚类噪音行占比高的容器也跳过
      var elText = nodeToText(el);
      if (noiseRatio(elText) > 0.4) continue;
      // 目录/列表形态（短行堆叠、无长段落）的容器直接跳过，避免又把目录当正文
      if (looksLikeLinkList(normalizeText(elText))) continue;
      var len = getTextLen(el);
      if (len > bestLen) { bestLen = len; best = el; }
    }
    if (!best) return null;

    // 正文被拆成多个同级 div 时，把同深度、同 class 的兄弟节点一起带上
    var parent = best.parentNode;
    if (!parent) return best;
    var minLen = bestLen / 4;
    var group = Array.prototype.slice.call(parent.children).filter(function (c) {
      return c.nodeName === best.nodeName &&
        (c.className === best.className || parent.children.length <= 3) &&
        getTextLen(c) >= minLen && linkRatio(c) <= 0.5;
    });
    if (group.length <= 1) return best;

    var frag = document.createDocumentFragment();
    group.forEach(function (c) { frag.appendChild(c.cloneNode(true)); });
    var holder = document.createElement('div');
    holder.appendChild(frag);
    return holder;
  }

  function nodeToText(node) {
    var out = '';
    function walk(n) {
      if (n.nodeType === 3) {
        // HTML 源码里的格式化换行/缩进不是正文换行，压成单个空格，
        // 否则行内元素（如评论数 span）会被挤成独立的一行数字，被误判为噪音
        out += (n.nodeValue || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
        return;
      }
      if (n.nodeType !== 1) return;
      var tag = n.nodeName;
      if (tag === 'BR') { out += '\n'; return; }
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
      // 评论数/点赞数等交互计数 span 不是正文，跳过（如 <span class="z count_0">0</span>）
      var cls = (typeof n.className === 'string' ? n.className : '');
      var onclick = n.getAttribute && n.getAttribute('onclick') || '';
      if (tag === 'SPAN' && /(^|\s)count[_-]?\d*(\s|$)|comment|postcomment|like[_-]?count|read[_-]?count/i.test(cls + ' ' + onclick)) return;
      var kids = n.childNodes;
      for (var i = 0; i < kids.length; i++) walk(kids[i]);
      if (BLOCK_TAGS.test(tag)) out += '\n';
    }
    walk(node);
    return out;
  }

  function normalizeText(s) {
    return s
      .replace(/\r\n?/g, '\n')
      // 去掉只含空格/制表符的整行（网页里 <p> </p> 会产生这类行）
      .replace(/^[ \t]+$/gm, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+|\n+$/g, '')
      .trim();
  }

  function extractText(doc) {
    if (!doc || !doc.body) return '';
    markHidden(doc);
    var root = doc.body.cloneNode(true);

    var excl = ['.tc-picked'].concat(
      (cfg.excludeSelector || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean)
    );
    try {
      root.querySelectorAll('[data-tc-hidden],' + excl.join(',')).forEach(function (el) {
        if (el.parentNode) el.parentNode.removeChild(el);
      });
    } catch (e) {}

    // 删除注释
    var walker = doc.createTreeWalker(root, NodeFilter.SHOW_COMMENT, null, false);
    var comments = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    comments.forEach(function (c) { if (c.parentNode) c.parentNode.removeChild(c); });

    var main = null;
    if (cfg.contentSelector) {
      try { main = root.querySelector(cfg.contentSelector); } catch (e) {}
      if (main) {
        // 去掉拾取时可能写入的临时标记节点
        var picked = main.querySelector('.tc-picked');
        if (picked && picked.parentNode) picked.parentNode.removeChild(picked);
      }
    }
    // 用户手动拾取的选择器优先；但若误选了目录/榜单（短行堆叠、无长段落），则回退自动识别
    var pickedByUser = !!(cfg.contentSelector && main && getTextLen(main) >= 20);
    var pickedText = pickedByUser ? normalizeText(nodeToText(main)) : '';
    if (pickedByUser && looksLikeLinkList(pickedText)) {
      pickedByUser = false;   // 手动选中的是目录，不信任，走自动识别
      main = null;
    }
    if (!pickedByUser) {
      main = null;
      // 常见正文容器：链接占比高的跳过（通常是目录/导航被误命名）
      for (var i = 0; i < COMMON_CONTENT.length; i++) {
        var el = null;
        try { el = root.querySelector(COMMON_CONTENT[i]); } catch (e) {}
        if (el && getTextLen(el) >= 100 && linkRatio(el) <= 0.5 && noiseRatio(nodeToText(el)) <= 0.4) { main = el; break; }
      }
      if (!main) main = findLargestSimpleContainer(root);
    }
    var text = normalizeText(nodeToText(main || root));
    // 兜底：结果像目录（短行堆叠、无长段落）时，在整页重新找真正的正文
    // 不用"更长"作为条件——目录往往比正文长得多；改用"含长段落"这个正面判据
    if (!pickedByUser && looksLikeLinkList(text)) {
      var best = null, bestLen = 0;
      var candidates = root.querySelectorAll('div,article,main,section,td,pre');
      for (var k = 0; k < candidates.length; k++) {
        var c = candidates[k];
        if (main && c !== main && c.contains && c.contains(main)) continue; // 跳过目录的祖先
        var ct = normalizeText(nodeToText(c));
        // 正文可能很短（尤其是测试或短文），只要有长段落即可，不设字符下限
        if (ct.length < 40 || looksLikeLinkList(ct) || !hasLongParagraph(ct) || noiseRatio(ct) > 0.4) continue;
        if (ct.length > bestLen) { bestLen = ct.length; best = ct; }
      }
      if (best) text = best;
    }
    return text;
  }

  /* ---------- 链接识别与请求 ---------- */

  var CHAPTER_RE = /(第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节回卷部篇集]|chapter[\s_\-]?\d+|\d+\s*[章节回])/i;

  // 归一化链接用于去重：去 hash 和常见跟踪参数，保留真正区分章节的参数（如 id/page）
  function canonicalUrl(abs) {
    try {
      var u = new URL(String(abs || ''));
      u.hash = '';
      var track = /^(utm_[a-z_]+|from|ref|referer|source|t|ts|_t|sid|spm|share_token)$/i;
      Array.from(u.searchParams.keys()).forEach(function (k) {
        if (track.test(k)) u.searchParams.delete(k);
      });
      return u.href;
    } catch (e) { return String(abs || '').split('#')[0]; }
  }

  // 同一章节号且标题相同视为重复；"第1章 上"与"第1章 下"标题不同，不会被误删
  function chapterKey(title) {
    var no = chapterNo(title, 0);
    return no ? ('#' + no + '|' + cleanChapterTitle(title)) : '';
  }

  function collectLinks(doc, baseUrl) {
    var links = doc.querySelectorAll(cfg.linkSelector ? cfg.linkSelector : 'a[href]');
    var seen = Object.create(null);
    var seenTitle = Object.create(null);
    var out = [];
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var href = a.getAttribute('href');
      if (!href || /^(javascript:|mailto:|tel:|#)/i.test(href.trim())) continue;
      var text = (a.innerText || a.textContent || '').trim();
      if (!cfg.linkSelector && !CHAPTER_RE.test(text) && !CHAPTER_RE.test(href) && !/^\d{1,4}$/.test(text)) continue;
      var abs;
      try { abs = new URL(href, baseUrl).href; } catch (e) { continue; }
      abs = canonicalUrl(abs);
      var ckey = chapterKey(text);
      if (seen[abs] || (ckey && seenTitle[ckey])) continue;
      seen[abs] = 1;
      if (ckey) seenTitle[ckey] = 1;
      out.push({ url: abs, title: text || abs });
      if (out.length >= cfg.maxChapters) break;
    }
    return out;
  }

  function decodeHtmlBuffer(buf) {
    var head = new TextDecoder('latin1').decode(new Uint8Array(buf).slice(0, 4096));
    var m = head.match(/charset\s*=\s*["']?\s*([\w-]+)/i);
    var charset = m ? m[1].toLowerCase() : 'utf-8';
    if (/^(gb2312|gbk|gb18030)$/.test(charset)) charset = 'gb18030';
    if (charset === 'utf8') charset = 'utf-8';
    try { return new TextDecoder(charset).decode(buf); }
    catch (e) { return new TextDecoder('utf-8').decode(buf); }
  }

  function fetchHtml(url) {
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        responseType: 'arraybuffer',
        timeout: 20000,
        headers: { Referer: (function () { try { return new URL(url).origin + '/'; } catch (e) { return location.href; } })() },
        onload: function (r) {
          if (!(r.status >= 200 && r.status < 400) && r.status !== 0) {
            var err = new Error('HTTP ' + r.status);
            err.retryable = /^(429|503|502|504|403)$/.test(String(r.status));
            return reject(err);
          }
          if (!r.response) return reject(new Error('空响应'));
          try { resolve(decodeHtmlBuffer(r.response)); }
          catch (e) { reject(e); }
        },
        onerror: function () { var e = new Error('网络错误'); e.retryable = true; reject(e); },
        ontimeout: function () { var e = new Error('请求超时'); e.retryable = true; reject(e); }
      });
    });
  }

  var requestTimes = [];

  /* 每次请求前执行：随机间隔 + 每分钟请求数上限 */
  async function throttle() {
    var wait = Math.max(0, Number(cfg.delay) || 0);
    var j = Math.max(0, Number(cfg.jitter) || 0);
    if (j > 0) wait += Math.floor(Math.random() * (j + 1));
    if (wait > 0) await sleep(wait);

    var limit = Math.max(0, Number(cfg.rpm) || 0);
    if (!limit) return;
    var now = Date.now();
    requestTimes = requestTimes.filter(function (t) { return now - t < 60000; });
    if (requestTimes.length >= limit) {
      var need = 60000 - (now - requestTimes[0]) + 100;
      if (statusEl) statusEl.textContent = '达到每分钟 ' + limit + ' 次上限，等待 ' + Math.ceil(need / 1000) + ' 秒...';
      await sleep(need);
      now = Date.now();
      requestTimes = requestTimes.filter(function (t) { return now - t < 60000; });
    }
    requestTimes.push(Date.now());
  }

  /* 被限流时按指数退避重试；遇到验证码页则停止整批任务 */
  async function fetchWithRetry(url) {
    var attempt = 0;
    var maxRetry = Math.max(0, Number(cfg.retry) || 0);
    while (true) {
      try {
        var html = await fetchHtml(url);
        var head = html.slice(0, 8000);
        // 标题检测：<title>里含验证码/安全验证等
        var blocked = /<title[^>]*>[^<]*(验证码|captcha|just a moment|安全验证|访问验证|人机验证)/i.test(head);
        // 正文检测：有些站点 title 正常，但正文里插入拦截提示（如"系统检测到您访问异常"）
        if (!blocked) {
          var plain = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
          blocked = /系统检测到您访问异常|访问异常.{0,20}验证码|输入验证码后可继续访问|请输入验证码后继续|安全验证.{0,10}继续访问|人机验证/.test(plain.slice(0, 30000));
        }
        if (blocked) {
          var stopErr = new Error('检测到验证码/安全验证页');
          stopErr.stop = true;
          throw stopErr;
        }
        return html;
      } catch (e) {
        if (e.stop) throw e;
        var retryable = e.retryable || /HTTP (429|503|502|504|403)/.test(e.message || '');
        if (retryable && attempt < maxRetry) {
          attempt++;
          var backoff = Math.max(500, Number(cfg.retryDelay) || 5000) * Math.pow(2, attempt - 1);
          backoff += Math.floor(Math.random() * 500);
          if (statusEl) statusEl.textContent = '被限流：' + Math.ceil(backoff / 1000) + '秒后重试（第 ' + attempt + '/' + maxRetry + ' 次）';
          await sleep(backoff);
          continue;
        }
        throw e;
      }
    }
  }

  /* ---------- 保存 ---------- */

  function saveText(text, filename, format) {
    // 所有 TXT 统一 CRLF：先归一为 LF，再整体转 CRLF（避免 \r\r\n）
    var body = format === 'md' ? text : text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    var content = (cfg.bom ? '\uFEFF' : '') + body;
    var type = format === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
    var blob = new Blob([content], { type: type });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = safeName(filename) + (format === 'md' ? '.md' : '.txt');
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 60000);
  }

  function metaText() {
    return '来源: ' + location.href + '\n标题: ' + (document.title || '') +
      '\n抓取时间: ' + new Date().toLocaleString() + '\n\n';
  }

  function saveCurrent(format) {
    if (busy) { notify('正在抓取，请稍候'); return; }
    var text = extractText(document);
    if (!text) { notify('没有提取到正文，试试设置正文选择器'); return; }
    var content = metaText() + (format === 'md' ? '# ' + (document.title || '正文') + '\n\n' : '') + text + '\n';
    saveText(content, document.title || 'page', format);
    notify('已保存当前页，共 ' + text.length + ' 字', { important: true });
  }

  function cn2num(s) {
    s = String(s || '').replace(/[０-９]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    }).trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    var digit = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    var unit = { 十: 10, 百: 100, 千: 1000 };
    var section = 0, num = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (digit[c] !== undefined) num = digit[c];
      else if (unit[c]) { section += (num || 1) * unit[c]; num = 0; }
      else break;
    }
    return section + num;
  }

  function chapterNo(title, fallback) {
    var t = String(title || '');
    var m = t.match(/第\s*([0-9０-９零〇一二两三四五六七八九十百千]+)\s*[章节回卷部篇集]/);
    if (m) return cn2num(m[1]) || fallback;
    m = t.match(/(\d+)/);
    return m ? parseInt(m[1], 10) : fallback;
  }

  function cleanChapterTitle(title) {
    return String(title || '')
      .replace(/^\s*第\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*[章节回卷部篇集]\s*/, '')
      .replace(/\s+/g, ' ').trim();
  }

  function inferBookName() {
    var t = document.title || '';
    t = t.replace(/[_\-—\s]*(最新章节列表|章节目录|小说目录|全文阅读|在线阅读|免费阅读|目录|阅读|小说).*$/i, '');
    t = t.replace(/[_\-—\s]*(速读谷|笔趣阁|起点中文网|纵横中文网|红袖添香|看书网).*$/i, '');
    return t.trim() || '未命名';
  }

  function inferAuthor() {
    var m = document.querySelector('meta[name="author"]');
    if (m && m.content) return m.content.trim();
    var body = (document.body && document.body.innerText || '').slice(0, 3000);
    var r = body.match(/作者[：:]\s*([^\s\r\n，,。]{2,20})/);
    return r ? r[1] : '';
  }

  function inferSite() {
    try { return location.hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  // 书名：去掉用户填写或标题里自带的书名号，避免输出《《书名》》
  function cleanBookName() {
    var b = (cfg.bookName || '').trim() || inferBookName();
    return b.replace(/[《》]/g, '').trim() || '未命名';
  }

  /* WKReader 兼容格式：章节标题行 " 第N章 标题 "，正文每段 4 空格缩进 */
  function buildWkText(results, partial) {
    var NL = '\r\n'; // WKReader 等 Windows 阅读器按 CRLF 分行，必须用 \r\n
    var nums = results.map(function (r, i) { return chapterNo(r.title, i + 1); });
    var min = Math.min.apply(null, nums), max = Math.max.apply(null, nums);
    var book = cleanBookName();
    var author = (cfg.author || '').trim() || inferAuthor();
    var out = '《' + book + '》' + (author ? '  作者：' + author : '') + NL +
      '章节范围：' + min + '-' + max + '章' + NL +
      '来源：' + ((cfg.sourceName || '').trim() || inferSite()) + NL +
      '网址：' + location.href + NL + NL + NL;
    results.forEach(function (r, i) {
      var title = cleanChapterTitle(r.title);
      out += ' 第' + nums[i] + '章' + (title ? ' ' + title : '') + ' ' + NL + NL;
      // 每段内部只保留单行，段与段之间恰好一个空行，避免阅读器渲染出多余空行
      var paras = String(r.text || '').split(/\n+/).map(function (p) {
        return p.trim().replace(/\s+/g, ' ');
      }).filter(function (p) {
        if (!p) return false;
        // 去掉正文里重复出现的章节标题行（网页正文常带一个 h1 标题）
        if (/^\s*第\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*[章节回卷部篇集](\s|$)/.test(p) && p.length <= 60) return false;
        // 去掉正文里的导航/榜单/页脚噪音行
        if (p.length <= 60 && isNoiseLine(p)) return false;
        // 去掉拦截提示（若验证码检测漏过）
        if (/系统检测到您访问异常|输入验证码|访问异常|验证码后可继续/.test(p)) return false;
        return true;
      });
      // 最后一道防线：若整段正文仍是目录/榜单（短行堆叠、无长段落），不要把目录写进文件
      // 必须在相邻去重之前判定——目录里大量重复的日期行去重后只剩 1 行，会绕过检测
      var joined = paras.join('\n');
      if (paras.length >= 8 && looksLikeLinkList(joined) && !hasLongParagraph(joined)) {
        paras = ['[正文提取失败：抓到的是目录/列表页，请用"拾取正文元素"手动选择正文区]'];
      }
      // 相邻重复段落去重（有些站点正文重复渲染两遍）
      paras = paras.filter(function (p, idx) {
        return idx === 0 || p !== paras[idx - 1];
      });
      if (!paras.length) paras = ['[未提取到正文]'];
      paras.forEach(function (p) { out += '    ' + p + NL + NL; });
    });
    return out.replace(/(?:\r\n)+$/, NL);
  }

  function wkFileName(results, partial) {
    var nums = results.map(function (r, i) { return chapterNo(r.title, i + 1); });
    var min = Math.min.apply(null, nums), max = Math.max.apply(null, nums);
    var book = cleanBookName();
    return book + '_' + min + '-' + max + '章' + (partial ? '-中途保存' : '');
  }

  function buildResultsText(results, format, partial) {
    if (cfg.wkMode && format !== 'md') return buildWkText(results, partial);
    var label = partial ? '中途保存' : '合集';
    var content = metaText() + '共 ' + results.length + ' 章（' + label + ' ' + new Date().toLocaleString() + '）\n\n';
    if (format === 'md') {
      content += '# ' + (document.title || '合集') + (partial ? '（中途保存）' : '') + '\n\n';
      results.forEach(function (r) { content += '\n## ' + r.title + '\n\n' + r.text + '\n'; });
    } else {
      results.forEach(function (r) {
        content += r.title + '\n\n' + r.text + '\n\n' + '------------------------------\n\n';
      });
    }
    return content;
  }

  // 保存前兜底去重：即使抓取环节漏过重复项，也不会写进文件
  function dedupeResults(results) {
    var out = [], seenUrl = Object.create(null), seenTitle = Object.create(null);
    (results || []).forEach(function (r) {
      if (!r) return;
      var u = canonicalUrl(r.url || '');
      var ckey = chapterKey(r.title);
      if ((u && seenUrl[u]) || (ckey && seenTitle[ckey])) return;
      if (u) seenUrl[u] = 1;
      if (ckey) seenTitle[ckey] = 1;
      out.push(r);
    });
    return out;
  }

  function saveResults(results, format, partial, quiet, important) {
    results = dedupeResults(results);
    if (!results.length) { notify('还没有抓取到内容', { important: true }); return; }
    var name = (cfg.wkMode && format !== 'md')
      ? wkFileName(results, partial)
      : (document.title || 'batch') + (partial ? '-中途保存' : '-合集');
    saveText(buildResultsText(results, format, partial), name, format);
    notify('已保存 ' + results.length + ' 章' + (partial ? '（部分）' : ''), { quiet: !!quiet, important: !!important });
  }

  async function batchCrawl(format) {
    if (busy) { notify('正在抓取，请稍候'); return; }
    var links = collectLinks(document, location.href);
    if (!links.length) {
      notify('未找到章节链接。请在设置中填写"章节链接选择器"，例如 .chapter-list a', { important: true });
      return;
    }
    if (!window.confirm('找到 ' + links.length + ' 个章节链接，开始批量抓取并合并为一个文件？')) return;

    busy = true;
    abortFlag = false;
    requestTimes = [];
    showPanel();
    var results = [];
    currentResults = results;
    currentFormat = format;
    try {
      for (var i = 0; i < links.length; i++) {
        if (abortFlag) break;
        if (statusEl) statusEl.textContent = '抓取中 ' + (i + 1) + '/' + links.length + '：' + links[i].title;
        await throttle();
        try {
          var html = await fetchWithRetry(links[i].url);
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var text = extractText(doc);
          results.push({ title: links[i].title, url: links[i].url, text: text || '[未提取到正文]' });
        } catch (e) {
          if (e.stop) {
            abortFlag = true;
            if (statusEl) statusEl.textContent = '已停止：' + e.message + '，请把请求间隔调大后再试';
            if (!window.confirm(e.message + '。已抓取 ' + results.length + ' 章。是否保存已抓取的部分？')) {
              results = [];
              currentResults = results;
            }
            break;
          }
          results.push({ title: links[i].title, url: links[i].url, text: '[抓取失败] ' + e.message });
        }
        var every = Math.max(0, Number(cfg.autoSaveEvery) || 0);
        // 自动保存静默：只更新面板状态栏，不弹系统通知（每 N 章一次会过于频繁）
        if (every > 0 && results.length % every === 0) saveResults(results, format, true, true);
      }
      if (results.length) saveResults(results, format, false, false, true);
      else notify('没有抓取到任何内容', { important: true });
    } finally {
      busy = false;
      if (statusEl && !abortFlag) statusEl.textContent = '完成';
    }
  }

  /* ---------- 面板 ---------- */

  function cssPath(el) {
    var parts = [];
    var esc = function (s) { return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s; };
    while (el && el.nodeType === 1 && el !== document.body && el !== document.documentElement) {
      var part = el.nodeName.toLowerCase();
      if (el.id) { parts.unshift('#' + esc(el.id)); break; }
      if (typeof el.className === 'string' && el.className.trim()) {
        var cls = el.className.trim().split(/\s+/).filter(function (c) { return /^[A-Za-z_][\w-]*$/.test(c); }).slice(0, 2);
        if (cls.length) part += '.' + cls.join('.');
      }
      var parent = el.parentNode;
      if (parent) {
        var same = Array.prototype.slice.call(parent.children).filter(function (c) { return c.nodeName === el.nodeName; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(el) + 1) + ')';
      }
      parts.unshift(part);
      el = parent;
    }
    return parts.join(' > ');
  }

  function classTokens(el) {
    if (!el || typeof el.className !== 'string') return [];
    return el.className.trim().split(/\s+/).filter(function (c) {
      return /^[A-Za-z_][\w-]*$/.test(c) && c.length <= 40;
    }).slice(0, 3);
  }

  /* 根据点击的章节链接，推断能匹配同一目录里所有章节链接的选择器 */
  function buildLinkSelector(a) {
    var candidates = [];
    var own = classTokens(a);
    if (own.length) candidates.push('a.' + own.join('.'));
    var p = a.parentElement;
    var esc = function (s) { return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s; };
    for (var depth = 0; p && depth < 3; depth++) {
      var pc = classTokens(p);
      if (pc.length) candidates.push('.' + pc.join('.') + ' a');
      if (p.id) candidates.push('#' + esc(p.id) + ' a');
      p = p.parentElement;
    }
    candidates.push(cssPath(a));
    for (var i = 0; i < candidates.length; i++) {
      var sel = candidates[i], count = 0;
      try {
        var nodes = document.querySelectorAll(sel);
        for (var j = 0; j < nodes.length; j++) {
          if (nodes[j].tagName === 'A' && nodes[j].getAttribute('href')) count++;
        }
      } catch (e) { continue; }
      if (count >= 2 && count <= 1000) return { sel: sel, count: count };
    }
    return { sel: cssPath(a), count: 1 };
  }

  function stopPicker() {
    if (!picker) return;
    document.removeEventListener('mouseover', picker.over, true);
    document.removeEventListener('click', picker.click, true);
    document.removeEventListener('keydown', picker.key, true);
    if (picker.hover) picker.hover.style.outline = '';
    document.body.style.cursor = '';
    picker = null;
  }

  function startPicker(mode) {
    mode = mode === 'link' ? 'link' : 'content';
    stopPicker();
    notify(mode === 'link'
      ? '拾取模式：点击目录里任意一个章节链接（按 Esc 取消）'
      : '拾取模式：把鼠标移到正文区域并点击（按 Esc 取消）');
    var p = { hover: null, mode: mode };
    p.over = function (e) {
      if (p.hover && p.hover !== e.target) p.hover.style.outline = '';
      p.hover = e.target;
      e.target.style.outline = '2px solid #e11d48';
    };
    p.click = function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (p.mode === 'link') {
        var a = e.target;
        while (a && a.nodeType === 1 && !(a.tagName === 'A' && a.getAttribute('href'))) a = a.parentElement;
        if (!a || a === document.body) { notify('请点击一个章节链接（<a> 标签）'); return; }
        var r = buildLinkSelector(a);
        var linkInput = panel && panel.querySelector('#tc-link');
        if (linkInput) linkInput.value = r.sel;
        cfg.linkSelector = r.sel;
        saveConfig();
        stopPicker();
        notify('章节链接选择器：' + r.sel + '（匹配 ' + r.count + ' 个链接）');
        return;
      }
      var sel = cssPath(e.target);
      var input = panel && panel.querySelector('#tc-sel');
      if (input) input.value = sel;
      cfg.contentSelector = sel;
      saveConfig();
      stopPicker();
      notify('正文选择器已设为：' + sel);
    };
    p.key = function (e) { if (e.key === 'Escape') stopPicker(); };
    picker = p;
    document.body.style.cursor = 'crosshair';
    document.addEventListener('mouseover', p.over, true);
    document.addEventListener('click', p.click, true);
    document.addEventListener('keydown', p.key, true);
  }

  function createPanel() {
    if (panel) return panel;
    var div = document.createElement('div');
    div.id = 'tc-panel';
    div.innerHTML =
      '<div id="tc-titlebar"><b>TextCrawler 文本抓取器</b><button id="tc-close" type="button">×</button></div>' +
      '<div id="tc-buttons">' +
      '<button type="button" data-act="txt">保存本页 TXT</button>' +
      '<button type="button" data-act="md">保存本页 MD</button>' +
      '<button type="button" data-act="batch">批量抓取章节</button>' +
      '<button type="button" data-act="pick">拾取正文元素</button>' +
      '<button type="button" data-act="picklink">拾取章节链接（点目录里的链接）</button>' +
      '<button type="button" data-act="savepartial">立即保存已抓内容（抓取中可用）</button>' +
      '</div>' +
      '<div id="tc-status">就绪。Alt+Q 存TXT / Alt+W 存MD / Alt+B 批量 / Alt+S 面板</div>' +
      '<div id="tc-settings">' +
      '<label>正文 CSS 选择器<input id="tc-sel" type="text" placeholder="留空自动识别，如 #content"></label>' +
      '<label>章节链接选择器<input id="tc-link" type="text" placeholder="用上方按钮拾取，或填 .chapter-list a"></label>' +
      '<label>排除选择器<input id="tc-exclude" type="text"></label>' +
      '<div class="tc-section-title">保存格式</div>' +
      '<label class="tc-check"><input id="tc-wkmode" type="checkbox"> WKReader 格式（章节分页）</label>' +
      '<label>书名（留空自动推断）<input id="tc-book" type="text" placeholder="如 有仙则名"></label>' +
      '<label>作者（留空自动推断）<input id="tc-author" type="text"></label>' +
      '<label>来源名称（留空用域名）<input id="tc-source" type="text" placeholder="如 速读谷"></label>' +
      '<div class="tc-section-title">频率控制（防拦截）</div>' +
      '<div id="tc-presets">' +
      '<button type="button" data-preset="slowest">超慢 10-15秒</button>' +
      '<button type="button" data-preset="safe">保守 3-5秒</button>' +
      '<button type="button" data-preset="slow">慢速 5-10秒</button>' +
      '<button type="button" data-preset="normal">标准 1-2秒</button>' +
      '<button type="button" data-preset="fast">快速 300ms</button>' +
      '</div>' +
      '<label>基础间隔 ms<input id="tc-delay" type="number" min="0" step="100"></label>' +
      '<label>随机抖动 ms（10-15秒：间隔10000 + 抖动5000）<input id="tc-jitter" type="number" min="0" step="100"></label>' +
      '<label>每分钟最多请求数（0=不限）<input id="tc-rpm" type="number" min="0" step="5"></label>' +
      '<label>限流失败重试次数<input id="tc-retry" type="number" min="0" step="1"></label>' +
      '<label>重试基础退避 ms（每次翻倍）<input id="tc-retrydelay" type="number" min="500" step="500"></label>' +
      '<label>每 N 章自动保存一次（0=仅手动）<input id="tc-autosave" type="number" min="0" step="1"></label>' +
      '<label class="tc-check"><input id="tc-bom" type="checkbox"> 写入 UTF-8 BOM（兼容旧记事本）</label>' +
      '<label>系统通知<select id="tc-notify"><option value="0">关闭（只看面板）</option><option value="1">仅关键（推荐）</option><option value="2">全部通知</option></select></label>' +
      '<button id="tc-save" type="button">保存设置</button>' +
      '</div>';
    document.body.appendChild(div);
    panel = div;
    statusEl = div.querySelector('#tc-status');

    var style = document.createElement('style');
    style.textContent =
      '#tc-panel{position:fixed;top:12px;right:12px;width:320px;max-height:calc(100vh - 24px);z-index:2147483647;background:#fff;color:#222;' +
      'border:1px solid #d4d4d8;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);' +
      'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;overflow-x:hidden;overflow-y:auto}' +
      '#tc-titlebar{display:flex;justify-content:space-between;align-items:center;padding:9px 12px;background:#f4f4f5;border-bottom:1px solid #e4e4e7}' +
      '#tc-titlebar button{border:0;background:transparent;font-size:18px;cursor:pointer;color:#52525b}' +
      '#tc-buttons{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:10px}' +
      '#tc-buttons button,#tc-save{padding:7px 4px;border:1px solid #d4d4d8;border-radius:6px;background:#fafafa;color:#18181b;cursor:pointer}' +
      '#tc-buttons button:hover,#tc-save:hover{background:#f1f5f9;border-color:#94a3b8}' +
      '#tc-buttons button[data-act="picklink"]{grid-column:1/-1;background:#eef2ff;border-color:#c7d2fe;color:#3730a3}' +
      '#tc-buttons button[data-act="savepartial"]{grid-column:1/-1;background:#ecfdf5;border-color:#a7f3d0;color:#065f46}' +
      '#tc-status{margin:0 10px 8px;padding:7px 8px;background:#f8fafc;border-radius:6px;color:#475569;min-height:32px;word-break:break-all}' +
      '#tc-settings{padding:0 10px 10px;display:grid;gap:7px}' +
      '#tc-settings label{display:grid;gap:3px;color:#52525b}' +
      '#tc-settings input[type=text],#tc-settings input[type=number],#tc-settings select{width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #d4d4d8;border-radius:5px;background:#fff;color:#18181b}' +
      '#tc-settings label.tc-check{display:flex;align-items:center;gap:6px}' +
      '#tc-settings label.tc-check input{width:auto}' +
      '#tc-settings .tc-section-title{font-weight:600;color:#334155;border-top:1px solid #e4e4e7;padding-top:7px;margin-top:2px}' +
      '#tc-presets{display:grid;grid-template-columns:repeat(2,1fr);gap:5px}' +
      '#tc-presets button{padding:5px 2px;border:1px solid #d4d4d8;border-radius:5px;background:#fff;color:#334155;cursor:pointer;font-size:12px}' +
      '#tc-presets button:hover{background:#eef2ff;border-color:#a5b4fc}';
    document.head.appendChild(style);

    function syncInputs() {
      div.querySelector('#tc-sel').value = cfg.contentSelector || '';
      div.querySelector('#tc-link').value = cfg.linkSelector || '';
      div.querySelector('#tc-exclude').value = cfg.excludeSelector || '';
      div.querySelector('#tc-wkmode').checked = !!cfg.wkMode;
      div.querySelector('#tc-book').value = cfg.bookName || '';
      div.querySelector('#tc-author').value = cfg.author || '';
      div.querySelector('#tc-source').value = cfg.sourceName || '';
      div.querySelector('#tc-delay').value = cfg.delay;
      div.querySelector('#tc-jitter').value = cfg.jitter;
      div.querySelector('#tc-rpm').value = cfg.rpm;
      div.querySelector('#tc-retry').value = cfg.retry;
      div.querySelector('#tc-retrydelay').value = cfg.retryDelay;
      div.querySelector('#tc-autosave').value = cfg.autoSaveEvery;
      div.querySelector('#tc-bom').checked = !!cfg.bom;
      div.querySelector('#tc-notify').value = String(cfg.notifyLevel == null ? 1 : cfg.notifyLevel);
    }
    syncInputs();
    panel.syncInputs = syncInputs;

    div.querySelector('#tc-close').onclick = function () { div.style.display = 'none'; stopPicker(); };
    div.querySelector('#tc-save').onclick = function () {
      cfg.contentSelector = div.querySelector('#tc-sel').value.trim();
      cfg.linkSelector = div.querySelector('#tc-link').value.trim();
      cfg.excludeSelector = div.querySelector('#tc-exclude').value.trim();
      cfg.wkMode = div.querySelector('#tc-wkmode').checked;
      cfg.bookName = div.querySelector('#tc-book').value.trim();
      cfg.author = div.querySelector('#tc-author').value.trim();
      cfg.sourceName = div.querySelector('#tc-source').value.trim();
      cfg.delay = Math.max(0, parseInt(div.querySelector('#tc-delay').value, 10) || 0);
      cfg.jitter = Math.max(0, parseInt(div.querySelector('#tc-jitter').value, 10) || 0);
      cfg.rpm = Math.max(0, parseInt(div.querySelector('#tc-rpm').value, 10) || 0);
      cfg.retry = Math.max(0, parseInt(div.querySelector('#tc-retry').value, 10) || 0);
      cfg.retryDelay = Math.max(500, parseInt(div.querySelector('#tc-retrydelay').value, 10) || 5000);
      cfg.autoSaveEvery = Math.max(0, parseInt(div.querySelector('#tc-autosave').value, 10) || 0);
      cfg.bom = div.querySelector('#tc-bom').checked;
      cfg.notifyLevel = Math.max(0, Math.min(2, parseInt(div.querySelector('#tc-notify').value, 10)));
      if (isNaN(cfg.notifyLevel)) cfg.notifyLevel = 1;
      saveConfig();
      notify('设置已保存');
    };
    var PRESETS = {
      slowest: { name: '超慢 10-15秒', delay: 10000, jitter: 5000, rpm: 0, retry: 4, retryDelay: 15000 },
      safe: { name: '保守 3-5秒', delay: 3000, jitter: 2000, rpm: 12, retry: 3, retryDelay: 10000 },
      slow: { name: '慢速 5-10秒', delay: 5000, jitter: 5000, rpm: 0, retry: 3, retryDelay: 10000 },
      normal: { name: '标准 1-2秒', delay: 1000, jitter: 1000, rpm: 30, retry: 2, retryDelay: 5000 },
      fast: { name: '快速 300ms', delay: 300, jitter: 200, rpm: 0, retry: 1, retryDelay: 2000 }
    };
    div.querySelectorAll('#tc-presets button').forEach(function (btn) {
      btn.onclick = function () {
        var v = PRESETS[btn.getAttribute('data-preset')] || PRESETS.normal;
        Object.keys(v).forEach(function (k) { if (k !== 'name') cfg[k] = v[k]; });
        saveConfig();
        syncInputs();
        notify('已应用' + v.name + ' 预设');
      };
    });
    div.querySelectorAll('#tc-buttons button').forEach(function (btn) {
      btn.onclick = function () {
        var act = btn.getAttribute('data-act');
        if (act === 'txt') saveCurrent('txt');
        else if (act === 'md') saveCurrent('md');
        else if (act === 'batch') batchCrawl('txt');
        else if (act === 'pick') startPicker();
        else if (act === 'picklink') startPicker('link');
        else if (act === 'savepartial') {
          if (!currentResults.length) notify('当前没有抓取中的内容，请先开始批量抓取');
          else saveResults(currentResults, currentFormat, true, false, true);
        }
      };
    });
    return div;
  }

  function showPanel() {
    createPanel();
    panel.style.display = 'block';
    if (panel.syncInputs) panel.syncInputs();
  }

  document.addEventListener('keydown', function (e) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    var k = (e.key || '').toLowerCase();
    if (k === 'q') { e.preventDefault(); saveCurrent('txt'); }
    else if (k === 'w') { e.preventDefault(); saveCurrent('md'); }
    else if (k === 'b') { e.preventDefault(); batchCrawl('txt'); }
    else if (k === 's') { e.preventDefault(); showPanel(); }
  });

  GM_registerMenuCommand('保存本页正文 (TXT)', function () { saveCurrent('txt'); });
  GM_registerMenuCommand('保存本页正文 (Markdown)', function () { saveCurrent('md'); });
  GM_registerMenuCommand('批量抓取章节并保存', function () { batchCrawl('txt'); });
  GM_registerMenuCommand('打开设置 / 拾取面板', showPanel);
})();
